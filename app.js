/* ===================================================================
   Controle de Férias — Supabase (Auth + Postgres com RLS)
   =================================================================== */

/* ---------- 1. Configuração ---------- */
const SUPABASE_URL = 'https://epvigdtksqfzamowcwww.supabase.co';
const SUPABASE_KEY = 'sb_publishable_4EaTbPcaZUD_4mHnCjue5w_wsLHhGEt'; 
// persistSession: false = a sessão fica só na memória da página; ao recarregar ou fechar, pede a senha de novo.
const sb = supabase.createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: false, detectSessionInUrl: false } });
const DAY = 864e5;
// O RH entra só com "usuario"; o e-mail interno do login é usuario@sistema.local.
const DOMINIO = 'sistema.local';
const emailDe = v => { v = v.trim().toLowerCase(); return v.includes('@') ? v : `${v}@${DOMINIO}`; };

const STATUS = ['Em Férias', 'Retornando em Breve', 'Férias Agendadas', 'Aguardando Aprovação', 'Ativo / Trabalhando', 'Afastado (INSS)'];
const STATUS_CLS = ['ferias', 'retorno', 'agendada', 'pend', 'ativo', 'afast'];
const REQ_LABEL = { pendente: ['Aguardando Aprovação', 'pend'], aprovada: ['Aguardando Baixa DP', 'retorno'],
  confirmada: ['Férias Agendadas', 'agendada'], recusada: ['Recusada', 'no'] };

// uu = unidades de cada usuário DP/Gerente ({usuario_id, unidade}); uuOk = migracao_unidades.sql já foi aplicada no banco
// quitOk = migracao_quitado.sql já foi aplicada (último período quitado e limite calculado)
// refOk = migracao_periodo.sql já foi aplicada (período aquisitivo nos pedidos)
// alertas = sino (ferias_alertas do usuário logado); alertasOk = migracao_alertas.sql já foi aplicada no banco
const state = { user: null, tab: 'geral', kpi: null, db: [], users: [], uu: [], uuOk: false, alertas: [], alertasOk: false, refOk: false, quitOk: false, afastOk: false };

// Permissões por ação (perfis autorizados). 'master' = logo, usuários e exclusões.
// A regra real fica no banco (RLS e funções); aqui só decide o que a tela mostra.
const CAN = { criar: ['Gerente', 'RH', 'DP', 'Master'], aprovar: ['RH', 'Master'], baixa: ['DP', 'RH', 'Master'],
  vincular: ['DP', 'RH', 'Master'], saldo: ['DP', 'RH', 'Master'], csv: ['DP', 'RH', 'Master'], lancar: ['RH', 'Master'], master: ['Master'] };
const can = a => CAN[a].includes(state.user.perfil);

const $ = s => document.querySelector(s);
const $$ = s => document.querySelectorAll(s);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const btn = (attrs, txt, c = '') => `<button class="btn sm ${c}" ${attrs}>${txt}</button>`;
const mgr = id => (state.users.find(u => u.id === id) || {}).nome || '—';

/* ---------- Foto do usuário (círculo com a foto ou as iniciais) ---------- */
// A foto é um JPEG pequeno em base64 guardado no perfil; só esse formato é aceito (tela e banco).
const fotoValida = f => typeof f === 'string' && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(f);
const iniciais = n => String(n || '?').trim().split(/\s+/).slice(0, 2).map(p => p[0]).join('').toUpperCase();
const avatar = (u, tam = 28) => `<span class="av" style="--av:${tam}px">${u && fotoValida(u.foto)
  ? `<img src="${u.foto}" alt="">` : esc(iniciais(u && u.nome))}</span>`;
// Responsável (gerente ou DP) com a foto ao lado do nome
const respHtml = id => { const u = state.users.find(x => x.id === id); return u ? avatar(u, 24) + esc(u.nome) : '—'; };

// Recorta o centro da imagem em quadrado e reduz para 160 px (fica com poucos KB)
function reduzirFoto(file, lado = 160) {
  return new Promise((ok, falha) => {
    const img = new Image(), url = URL.createObjectURL(file);
    img.onload = () => {
      const c = document.createElement('canvas'); c.width = c.height = lado;
      const s = Math.min(img.width, img.height);
      c.getContext('2d').drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, lado, lado);
      URL.revokeObjectURL(url); ok(c.toDataURL('image/jpeg', 0.85));
    };
    img.onerror = () => { URL.revokeObjectURL(url); falha(new Error('Esse arquivo não é uma imagem válida.')); };
    img.src = url;
  });
}
async function salvarFoto(foto) {
  if (!(await run(sb.rpc('ferias_definir_foto', { p_foto: foto })))) return;
  state.user = state.users.find(u => u.id === state.user.id) || state.user;
  renderFoto();
}
function renderFoto() {
  $('#meAvatar').innerHTML = avatar(state.user, 36);
  $('#meAvatarX').hidden = !fotoValida(state.user.foto);
}
const key = e => e.setor + '|' + e.codigo; // funcionário do RH = unidade + código

/* ---------- 2. Datas (strings AAAA-MM-DD, horário local) ---------- */
const parse = s => new Date(s + 'T00:00:00');
const iso = d => new Date(d - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 10);
const hoje = () => iso(new Date());
const addDays = (s, n) => { const d = parse(s); d.setDate(d.getDate() + n); return iso(d); };
const diff = (a, b) => Math.round((parse(a) - parse(b)) / DAY); // a - b em dias
const fmt = s => parse(s).toLocaleDateString('pt-BR');
const fim = f => addDays(f.inicio, f.dias - 1);                 // último dia de gozo

/* ---------- 3. Dados (Supabase) ---------- */
// Funcionários do RH (já com vínculo), pedidos e usuários; o banco filtra por perfil.
async function carregar() {
  const [c, p, u, uu, al, rf, qt, af] = await Promise.all([
    sb.rpc('ferias_colaboradores'),
    sb.from('ferias_pedidos').select('*'),
    sb.from('ferias_perfis').select('*').order('nome'),
    sb.from('ferias_usuario_unidades').select('*'),
    sb.from('ferias_alertas').select('*').order('criado_em', { ascending: false }).limit(50),
    sb.from('ferias_pedidos').select('periodo_inicio').limit(1), // sonda: a coluna só existe depois da migração 4
    sb.from('ferias_vinculos').select('id,quitado_ate'), // só existe depois da migração 5
    sb.from('ferias_vinculos').select('id,afastado_desde'), // só existe depois da migração 8 (afastamento INSS)
  ]);
  const err = c.error || p.error || u.error;
  if (err) return alert(err.message);
  // tolerante: se uma migração ainda não rodou, o sistema segue funcionando sem essa parte
  state.uuOk = !uu.error; state.uu = uu.error ? [] : uu.data;
  state.refOk = !rf.error;
  state.quitOk = !qt.error;
  state.afastOk = !af.error;
  const afas = new Map((af.error ? [] : af.data).map(x => [x.id, x.afastado_desde]));
  const quit = new Map((qt.error ? [] : qt.data).map(x => [x.id, x.quitado_ate]));
  state.alertasOk = !al.error; state.alertas = al.error ? [] : al.data;
  // traduz as colunas do RH para os nomes usados na tela (unidade = setor, função = cargo)
  state.db = c.data.map(r => ({ id: r.vinculo_id, codigo: r.codigo, nome: r.nome, cargo: r.funcao, setor: r.unidade,
    gerente_id: r.gerente_id, admissao: r.admissao, limite2: r.limite2, saldo: r.saldo, quitado_ate: quit.get(r.vinculo_id) || null, afastado_desde: afas.get(r.vinculo_id) || null,
    ferias: p.data.filter(f => f.vinculo_id === r.vinculo_id) }));
  state.users = u.data;
}

/* ---------- Sino de alertas ---------- */
// RH/DP/Master: novas solicitações pendentes. Gerente (ou DP responsável): aprovada, recusada ou dias reduzidos.
// Os alertas são criados pelo banco; cada usuário só enxerga e marca como lidos os próprios.
let timerAlertas = null;
async function carregarAlertas() {
  if (!state.user) return;
  const r = await sb.from('ferias_alertas').select('*').order('criado_em', { ascending: false }).limit(50);
  if (r.error) return;
  // chegou alerta novo: recarrega também os pedidos, para o atalho "Ver solicitação" achar a linha
  if (r.data.some(a => !state.alertas.some(x => x.id === a.id))) { await carregar(); return render(); }
  state.alertasOk = true; state.alertas = r.data;
  renderSino();
}
// A cada minuto e ao voltar para a aba, busca alertas novos (sem recarregar a página)
function iniciarAlertas() {
  clearInterval(timerAlertas);
  timerAlertas = setInterval(() => { if (!document.hidden) carregarAlertas(); }, 60000);
}
const pararAlertas = () => clearInterval(timerAlertas);

const diasTxt = n => `${n} ${n === 1 ? 'dia' : 'dias'}`;
function alertaHtml(a) {
  const d = a.dados || {}, linha = (r, v) => v ? `<div><span class="al-r">${r}</span> ${v}</div>` : '';
  const periodo = d.inicio ? `${fmt(d.inicio)} a ${fmt(addDays(d.inicio, d.dias - 1))} (${diasTxt(d.dias)}${d.abono ? ' + abono' : ''})${d.periodo_inicio ? (state.user.perfil === 'RH' ? ' · período aquisitivo ' : ' · ref. ') + rotuloPeriodo(d.periodo_inicio) : ''}` : '';
  const quem = d.por ? `${esc(d.por)} (${esc(d.por_perfil)})` : '';
  const func = `${esc(d.funcionario)}${d.unidade ? ' · ' + esc(d.unidade) : ''}`;
  let titulo, corpo;
  if (a.tipo === 'nova') {
    titulo = 'Nova solicitação de férias';
    corpo = linha('Funcionário:', func) + linha('Solicitante:', esc(d.responsavel)) + linha('Período:', periodo);
  } else if (a.tipo === 'aprovada') {
    titulo = 'Solicitação aprovada';
    corpo = linha('Funcionário:', func) + linha('Aprovada por:', quem) + linha('Período:', periodo);
  } else if (a.tipo === 'recusada') {
    titulo = 'Solicitação recusada';
    corpo = linha('Funcionário:', func) + linha('Recusada por:', quem) + linha('Justificativa:', esc(d.justificativa));
  } else {
    titulo = d.aprovou ? 'Aprovada com redução de dias' : 'Dias de férias reduzidos';
    corpo = linha('Funcionário:', func) + linha('Por:', quem)
      + `<div class="al-dias"><span>Solicitado <b>${diasTxt(d.dias_original)}</b></span> → <span>Nova quantidade aprovada <b>${diasTxt(d.dias_novo)}</b></span></div>`
      + linha('Justificativa:', esc(d.justificativa)) + linha('Período:', periodo);
  }
  const quando = new Date(a.criado_em).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
  return `<article class="al ${a.lida ? '' : 'nova'} al-${a.tipo}">
    <header><b>${titulo}</b><time>${quando}</time></header>${corpo}
    <footer>${a.pedido_id ? btn(`data-al-ver="${a.id}" data-p="${a.pedido_id}"`, 'Ver solicitação', 'accent') : ''}
      ${a.lida ? '' : btn(`data-al-lida="${a.id}"`, 'Marcar como lida', 'ghost')}</footer></article>`;
}
function renderSino() {
  $('#sino').hidden = !state.alertasOk; // sem a migração do banco, o sino fica oculto
  const n = state.alertas.filter(a => !a.lida).length, bd = $('#sinoN');
  bd.hidden = !n; bd.textContent = n > 99 ? '99+' : n;
  $('#sino').setAttribute('aria-label', n ? `Alertas: ${n} não lido${n > 1 ? 's' : ''}` : 'Alertas');
  $('#sinoTodas').disabled = !n;
  $('#sinoLista').innerHTML = state.alertas.map(alertaHtml).join('') || '<p class="hint al-vazio">Nenhum alerta por enquanto.</p>';
}
function sinoAberto(abrir) {
  $('#sinoPainel').hidden = !abrir; $('#sino').setAttribute('aria-expanded', abrir);
  if (abrir) carregarAlertas();
}
// Marca como lidos (ids = lista, ou null = todos); atualiza o contador na hora e confirma no banco
async function marcarLidas(ids) {
  state.alertas.forEach(a => { if (!a.lida && (!ids || ids.includes(a.id))) a.lida = true; });
  renderSino();
  const { error } = await sb.rpc('ferias_marcar_lidas', { p_ids: ids });
  if (error) { alert(error.message); carregarAlertas(); }
}
// Atalho do alerta: abre a aba Solicitações, rola até o pedido e o destaca
function irParaSolicitacao(pedidoId, alertaId) {
  marcarLidas([alertaId]); sinoAberto(false);
  state.tab = 'solic'; render();
  const tr = document.querySelector(`#reqBody tr[data-pedido="${pedidoId}"]`);
  if (!tr) return alert('Esta solicitação não está mais disponível (foi excluída ou está fora das suas unidades).');
  tr.scrollIntoView({ behavior: 'smooth', block: 'center' });
  tr.classList.add('flash'); setTimeout(() => tr.classList.remove('flash'), 2500);
}

// Executa uma consulta/RPC; em caso de sucesso recarrega e redesenha.
async function run(q) {
  const { error } = await q;
  if (error) return alert(error.message);
  await carregar(); render();
  return true;
}

// Usuários e senhas: a Edge Function usa a chave de serviço, que nunca fica no navegador.
async function usuarios(corpo) {
  const { error } = await sb.functions.invoke('ferias-usuarios', { body: corpo });
  if (error) {
    const r = typeof (error.context || {}).json === 'function' ? await error.context.json().catch(() => null) : null;
    return alert((r && r.erro) || error.message);
  }
  await carregar(); render();
  return true;
}

/* ---------- 4. Regras de negócio ---------- */
// Colaboradores monitorados (com vínculo); gerente só a própria equipe (o banco também garante isso).
const team = () => state.db.filter(e => e.id && (state.user.perfil !== 'Gerente' || e.gerente_id === state.user.id));

// Status em tempo real: só férias confirmadas pelo DP contam como gozo/agendamento.
function statusOf(e) {
  if (e.afastado_desde) return STATUS[5]; // afastado pelo INSS: sem férias, sem alertas de vencimento
  const h = hoje(), ok = e.ferias.filter(f => f.status === 'confirmada');
  const atual = ok.find(f => f.inicio <= h && h <= fim(f));
  if (atual) return diff(fim(atual), h) <= 5 ? STATUS[1] : STATUS[0];
  if (e.ferias.some(f => f.status === 'pendente' || f.status === 'aprovada')) return STATUS[3];
  if (ok.some(f => f.inicio > h)) return STATUS[2];
  return STATUS[4];
}

// Regra interna com folga de 60 dias (alerta em 120, crítico em 90),
// exibindo ao usuário como se faltassem 60 e 30 dias.
const FOLGA = 60; // dias de folga internos entre o limite real e o limite exibido ao Gerente
// Limite exibido: DP, RH e Master veem a data real; o Gerente vê a data fictícia (real − 60 dias),
// que coincide com o "Vence em X dias" mostrado ao lado.
const limiteExibido = e => state.user.perfil === 'Gerente' ? addDays(e.limite2, -FOLGA) : e.limite2;

function urgencia(e) {
  if (e.saldo <= 0 || e.afastado_desde) return null;
  const dias = diff(e.limite2, hoje());
  if (dias > 120) return null;
  const diasVisiveis = dias - FOLGA;
  return {
    dias, // usado para ordenação interna se precisar
    diasVisiveis,
    nivel: dias <= 90 ? 'crit' : 'warn',
  };
}

const urgTag = u => u
  ? `<span class="tag ${u.nivel}">${u.diasVisiveis < 0 ? `Vencido há ${-u.diasVisiveis} dias` : `Vence em ${u.diasVisiveis} dias`}</span>`
  : '';

// Início do próximo período aquisitivo a quitar: logo depois do último período quitado/lançado; sem nenhum, a admissão.
function inicioProxPeriodo(e) {
  if (e.quitado_ate) return addMeses(e.quitado_ate, 12);
  const ult = e.ferias.filter(f => f.status === 'confirmada' && f.periodo_inicio).map(f => f.periodo_inicio).sort().pop();
  return ult ? addMeses(ult, 12) : e.admissao;
}
// Data em que o colaborador passa a ter direito às férias: fim do período aquisitivo a quitar (início + 12 meses).
const direitoDesde = e => addMeses(inicioProxPeriodo(e), 12);

// Já pode sair: sem pedidos, com saldo e com o período aquisitivo a quitar já completo.
const podeSair = e => !e.afastado_desde && !e.ferias.length && e.saldo > 0 && direitoDesde(e) <= hoje();

// Trava do Gerente: até o dia 15 pode pedir para o mês seguinte; do dia 16 em diante, só a partir do 2º mês seguinte.
// Ex.: 15/11 → 01/12; 16/11 → 01/01 (o Date do JS já vira o ano sozinho).
const regraGerente = () => !!state.user && state.user.perfil === 'Gerente';
function inicioMinimoGerente() {
  const [a, m, d] = hoje().split('-').map(Number); // m = 1..12
  return iso(new Date(a, m - 1 + (d <= 15 ? 1 : 2), 1));
}
// Aplica o "min" no campo de data e mostra o aviso da regra (só para Gerente; outros perfis ficam como antes).
function aplicarRegraData() {
  const campo = $('#reqForm [name=inicio]'), aviso = $('#reqRegra'), g = regraGerente();
  const dp = state.user && state.user.perfil === 'DP';
  const rh = state.user && state.user.perfil === 'RH';
  aviso.hidden = !g && !dp && !rh;
  if (rh) aviso.textContent = 'Como RH, você pode solicitar férias para qualquer colaborador, sem a regra de data do gerente.';
  if (dp) aviso.textContent = 'Como DP, você solicita férias apenas para os funcionários vinculados a você (aba Vínculos).';
  if (!g) return campo.removeAttribute('min');
  campo.min = inicioMinimoGerente();
  aviso.textContent = `Regra do gerente: até o dia 15 é possível solicitar férias para o mês seguinte; a partir do dia 16, somente do 2º mês seguinte em diante. Primeira data permitida hoje: ${fmt(campo.min)}.`;
}

// Saldo livre = saldo − pedidos ainda pendentes (dias de gozo + 10 se houver abono).
const custo = f => f.dias + (f.abono ? 10 : 0);
const disponivel = e => e.saldo - e.ferias.filter(f => f.status === 'pendente').reduce((s, f) => s + custo(f), 0);

// KPIs: [chave, título, ícone, filtro]
const KPIS = [
  ['total', 'Total de Colaboradores', 'users', () => true],
  ['ferias', 'Em Férias Hoje', 'sun', e => [STATUS[0], STATUS[1]].includes(statusOf(e))],
  ['retorno', 'Retornando em 5 dias', 'undo-2', e => statusOf(e) === STATUS[1]],
  ['pend', 'Pedidos Pendentes', 'clock', e => statusOf(e) === STATUS[3]],
  ['alerta', 'Vencimento < 60 dias', 'triangle-alert', e => !!urgencia(e)],
];

/* ---------- 5. Renderização ---------- */
function render() {
  renderBanner(); renderKpis(); renderFilters(); renderTable(); renderRequests(); renderVinculos(); renderUsers(); renderAnalise();
  $$('[data-panel]').forEach(s => s.hidden = s.id !== state.tab);
  $$('[data-tab]').forEach(b => b.classList.toggle('on', b.dataset.tab === state.tab));
  $('#reqForm').hidden = !can('criar'); // a lista só traz quem já tem direito às férias (ver paraSolicitar)
  $('#lancForm').hidden = !can('lancar');
  aplicarRegraData(); renderPeriodos(); renderFoto(); renderSino();
  window.lucide && lucide.createIcons();
}

function renderBanner() {
  const lista = team().map(e => ({ e, u: urgencia(e) })).filter(x => x.u).sort((a, b) => a.u.dias - b.u.dias);
  const b = $('#banner');
  b.hidden = !lista.length;
  if (!lista.length) return;
  b.className = 'banner ' + (lista.some(x => x.u.nivel === 'crit') ? 'crit' : 'warn');
  b.innerHTML = `<i data-lucide="triangle-alert"></i><span><b>${lista.length} colaborador(es)</b> com o 2º período vencendo em até 60 dias: `
    + lista.map(x => `${esc(x.e.nome)} (${x.u.diasVisiveis} d)`).join(', ') + '</span>';
}

function renderKpis() {
  $('#kpis').innerHTML = KPIS.map(([k, titulo, icone, fn]) =>
    `<button class="glass kpi ${state.kpi === k ? 'on' : ''} ${k === 'alerta' ? 'alert' : ''}" data-k="${k}">
       <span><i data-lucide="${icone}"></i>${titulo}</span><b>${team().filter(fn).length}</b></button>`).join('');
}

// Preenche um <select> preservando a seleção atual.
function fillSelect(sel, opts, first) {
  const v = sel.value;
  sel.innerHTML = `<option value="">${first}</option>` + opts.map(o => `<option>${esc(o)}</option>`).join('');
  sel.value = v;
}
function renderFilters() {
  fillSelect($('#fSetor'), [...new Set(team().map(e => e.setor))].sort(), 'Todas as unidades');
  fillSelect($('#fStatus'), STATUS, 'Todos os status');
  const k = KPIS.find(x => x[0] === state.kpi);
  $('#kpiChip').hidden = !k;
  if (k) $('#kpiChip').innerHTML = `Filtro: ${k[1]} ✕`;
  const opt = e => `<option value="${e.id}">${esc(e.nome)} — saldo livre ${disponivel(e)} d</option>`;
  const lanc = team().filter(e => !e.afastado_desde), req = paraSolicitar();
  [['#lancForm', lanc], ['#reqForm', req]].forEach(([id, lista]) => {
    const f = $(id), sel = f.elements.emp, antes = sel.value;
    sel.innerHTML = '<option value="">—</option>' + lista.map(opt).join('');
    f._emps = lista;
    sel.value = [...sel.options].some(o => o.value === antes) ? antes : '';
    if (!sel.value && f.elements.empBusca) f.elements.empBusca.value = '';
  });
}

// Busca inteligente de colaborador (mesma busca da aba Vínculos) nos formulários de solicitação e de lançamento.
function bindEmpBusca() {
  ['#reqForm', '#lancForm'].forEach(id => {
    const f = $(id), inp = f.elements.empBusca, sel = f.elements.emp, lista = f.querySelector('.ac-lista');
    let itens = [], ativo = -1;
    const fechar = () => { lista.hidden = true; lista.innerHTML = ''; inp.setAttribute('aria-expanded', 'false'); itens = []; ativo = -1; };
    const marcar = i => {
      const lis = [...lista.querySelectorAll('li[data-i]')]; if (!lis.length) return;
      ativo = (i + lis.length) % lis.length;
      lis.forEach((li, n) => li.classList.toggle('on', n === ativo)); lis[ativo].scrollIntoView({ block: 'nearest' });
    };
    const abrir = () => {
      const termos = norm(inp.value).split(/\s+/).filter(Boolean);
      if (!termos.length) return fechar();
      itens = (f._emps || []).filter(e => { const t = norm(`${e.nome} ${e.codigo} ${e.setor} ${e.cargo}`); return termos.every(x => t.includes(x)); })
        .sort((a, b) => a.nome.localeCompare(b.nome)).slice(0, 30);
      lista.innerHTML = itens.map((e, i) => `<li role="option" data-i="${i}"><b>${esc(e.nome)}</b>
        <small>cód. ${esc(e.codigo)} · ${esc(e.setor)} · saldo livre ${disponivel(e)} d</small></li>`).join('')
        || '<li class="vazio" aria-disabled="true">Nenhum colaborador encontrado</li>';
      lista.hidden = false; inp.setAttribute('aria-expanded', 'true'); marcar(0);
    };
    const escolher = i => {
      const e = itens[i]; if (!e) return;
      sel.value = e.id; inp.value = `${e.nome} — cód. ${e.codigo} · ${e.setor}`;
      sel.dispatchEvent(new Event('change')); fechar();
    };
    inp.oninput = () => { if (sel.value) { sel.value = ''; sel.dispatchEvent(new Event('change')); } abrir(); }; // digitou de novo: a escolha anterior deixa de valer
    inp.onfocus = () => { if (inp.value.trim() && !sel.value) abrir(); };
    inp.onblur = fechar;
    inp.onkeydown = ev => {
      const aberta = !lista.hidden;
      if (ev.key === 'ArrowDown') { ev.preventDefault(); aberta ? marcar(ativo + 1) : abrir(); }
      else if (ev.key === 'ArrowUp' && aberta) { ev.preventDefault(); marcar(ativo - 1); }
      else if (ev.key === 'Enter' && aberta && itens.length) { ev.preventDefault(); escolher(ativo); }
      else if (ev.key === 'Escape' && aberta) { ev.preventDefault(); fechar(); }
    };
    lista.onmousedown = ev => { ev.preventDefault(); const li = ev.target.closest('li[data-i]'); if (li) escolher(+li.dataset.i); };
    lista.onmouseover = ev => { const li = ev.target.closest('li[data-i]'); if (li) marcar(+li.dataset.i); };
    f.addEventListener('reset', () => { fechar(); setTimeout(() => { sel.value = ''; }); });
  });
}
// Quem pode ter férias solicitadas por este usuário: o DP só pede para os funcionários vinculados a ele.
// Só pode solicitar para quem já tem direito às férias (período aquisitivo completo) e ainda tem saldo de dias.
const temDireito = e => !e.afastado_desde && e.saldo > 0 && direitoDesde(e) <= hoje();
const paraSolicitar = () => team().filter(e => temDireito(e) && (state.user.perfil !== 'DP' || e.gerente_id === state.user.id));

// Lista filtrada por busca, setor, status e KPI ativo.
function filtered() {
  const q = $('#q').value.toLowerCase(), se = $('#fSetor').value, st = $('#fStatus').value;
  const k = state.kpi && KPIS.find(x => x[0] === state.kpi)[3];
  return team().filter(e => (!q || (e.nome + e.cargo + e.codigo).toLowerCase().includes(q))
    && (!se || e.setor === se) && (!st || statusOf(e) === st) && (!k || k(e)));
}

const acoesEmp = e => [
  can('vincular') ? btn(`data-ea="edit" data-e="${esc(key(e))}"`, 'Vínculo', 'ghost') : '',
  can('saldo') ? btn(`data-ea="saldo" data-e="${esc(key(e))}"`, 'Saldo', 'ghost') : '',
  can('vincular') && state.afastOk ? (e.afastado_desde ? btn(`data-ea="retorno" data-e="${esc(key(e))}"`, 'Registrar retorno', 'accent') : btn(`data-ea="afastar" data-e="${esc(key(e))}"`, 'Afastar (INSS)', 'ghost')) : '',
  can('master') ? btn(`data-ea="del" data-e="${esc(key(e))}"`, 'Remover vínculo', 'red') : ''].join(' ');

// Ano aquisitivo na Visão Geral: o das próximas férias programadas (ou em andamento); sem programação,
// o último período completo, que é o que o colaborador já pode tirar.
function anoAquisitivoDe(e) {
  const h = hoje(), f = e.ferias.filter(x => PED_ATIVOS.includes(x.status) && fim(x) >= h).sort((a, b) => a.inicio.localeCompare(b.inicio))[0];
  const ps = periodosDe(e, f ? f.inicio : h), p = ps[ps.length - 1];
  if (!f && e.quitado_ate) { // período quitado informado: o ano atual é o próximo a quitar
    const ini = addMeses(e.quitado_ate, 12);
    return { rot: rotuloPeriodo(ini), nota: addMeses(ini, 12) <= h ? 'já completo' : 'em curso' };
  }
  return f ? { rot: rotuloPeriodo(f.periodo_inicio || p.ini), nota: 'férias programadas' }
    : { rot: rotuloPeriodo(p.ini), nota: p.completo ? 'já completo' : 'em curso' };
}
const anoAquisitivoHtml = e => { const a = anoAquisitivoDe(e); return `<b>${a.rot}</b><small class="sub">${a.nota}</small>`; };

function renderTable() {
  const extra = state.user.perfil !== 'Gerente'; // colunas extras (código e ações) fora do perfil Gerente
  $('#thead').innerHTML = `<tr>${extra ? '<th>Cód.</th>' : ''}<th>Colaborador</th><th>Unidade</th><th>Responsável</th><th>Status</th>${extra ? '<th>Ano aquisitivo</th>' : ''}<th>Limite 2º período</th><th>Saldo</th>${extra ? '<th>Ações</th>' : ''}</tr>`;
  const rows = filtered().sort((a, b) => ((urgencia(a) || {}).dias ?? 1e9) - ((urgencia(b) || {}).dias ?? 1e9));
  $('#tbody').innerHTML = rows.map(e => {
    const u = urgencia(e), s = statusOf(e);
    return `<tr class="${u ? u.nivel : ''}">${extra ? `<td>${e.codigo}</td>` : ''}
      <td>${esc(e.nome)}<small>${esc(e.cargo)}</small></td><td>${esc(e.setor)}</td><td>${respHtml(e.gerente_id)}</td>
      <td><span class="tag s-${STATUS_CLS[STATUS.indexOf(s)]}">${s}</span>${podeSair(e) && !u ? ' <span class="tag info">Já pode sair de férias</span>' : ''}</td>
      ${extra ? `<td>${anoAquisitivoHtml(e)}</td>` : ''}
      <td>${fmt(limiteExibido(e))} ${urgTag(u)}</td><td>${e.saldo} d</td>${extra ? `<td>${acoesEmp(e)}</td>` : ''}</tr>`;
  }).join('') || `<tr><td class="empty" colspan="9">Nenhum colaborador encontrado.</td></tr>`;
}

// Ano de referência visível: o Gerente só o vê depois que o pedido foi aprovado (quem aprova é quem escolhe).
const refVisivel = f => !!f.periodo_inicio && (state.user.perfil !== 'Gerente' || ['aprovada', 'confirmada'].includes(f.status));
// Períodos que ainda podem receber este pedido (os não quitados); o do pedido sempre entra na lista.
function periodosAbertos(e, f) {
  let ps = periodosDe(e, f.inicio).map(p => p.ini);
  if (e.quitado_ate) ps = periodosAPartir(addMeses(e.quitado_ate, 12), f.inicio).map(p => p.ini);
  if (f.periodo_inicio && !ps.includes(f.periodo_inicio)) ps.push(f.periodo_inicio);
  return ps.sort();
}
function seletorReferencia(e, f) {
  const ps = periodosAbertos(e, f), sel = f.periodo_inicio && ps.includes(f.periodo_inicio) ? f.periodo_inicio : ps[0];
  return `<label class="refsel" title="Ano de referência (período aquisitivo) destas férias"><small>Ref.</small> <select data-ref="${f.id}" data-atual="${f.periodo_inicio || ''}">${
    ps.map(i => `<option value="${i}"${i === sel ? ' selected' : ''}>${rotuloPeriodo(i)}</option>`).join('')}</select></label>`;
}

function renderRequests() {
  const p = state.user.perfil;
  const reqs = team().flatMap(e => e.ferias.map(f => ({ e, f })))
    .sort((a, b) => b.f.inicio.localeCompare(a.f.inicio));
  $('#reqBody').innerHTML = reqs.map(({ e, f }) => {
    const [label, cls] = REQ_LABEL[f.status];
    const b = (a, txt, c) => btn(`data-act="${a}" data-p="${f.id}"`, txt, c);
    // O DP não aprova, recusa nem reduz solicitações (o banco também recusa): é decisão do RH ou Master.
    const propria = p === 'DP' && e.gerente_id === state.user.id, decide = can('aprovar');
    const acoes = [
      f.status === 'pendente' && decide ? (state.refOk && state.user.perfil === 'RH' ? seletorReferencia(e, f) + ' ' : '') + b('ok', 'Aprovar', 'accent') + ' ' + b('no', 'Recusar', 'red') : '',
      f.status === 'aprovada' && can('baixa') && !propria ? b('fim', 'Confirmar baixa', 'accent') : '',
      // RH e Master podem reduzir os dias (faltas não justificadas), com justificativa obrigatória
      decide && f.status !== 'recusada' && f.dias > 1 ? b('red', 'Reduzir dias', 'ghost') : '',
      p === 'DP' && ['pendente', 'aprovada'].includes(f.status) ? '<small class="sub">Decisão do RH ou Master</small>' : '',
      can('master') ? b('del', 'Excluir', 'red') : ''].join(' ');
    const reduzido = f.dias_original && f.dias_original !== f.dias
      ? `<small class="reduzido">Reduzido de ${f.dias_original} para ${f.dias} dias — ${esc(f.reducao_justificativa || '')}</small>` : '';
    return `<tr data-pedido="${f.id}"><td>${esc(e.nome)}${refVisivel(f) ? `<small class="sub${state.user.perfil === 'RH' ? ' per-rh' : ''}">${state.user.perfil === 'RH' ? 'Período aquisitivo ' : 'Ref. '}${rotuloPeriodo(f.periodo_inicio)}</small>` : ''}</td><td>${fmt(f.inicio)}</td><td>${fmt(fim(f))}</td>
      <td>${f.dias}${f.abono ? ' + 10 (abono)' : ''}${reduzido}</td><td><span class="tag s-${cls}">${label}</span></td>
      <td>${esc(f.justificativa || '—')}</td><td>${acoes}</td></tr>`;
  }).join('') || `<tr><td class="empty" colspan="7">Nenhuma solicitação.</td></tr>`;
}

// Aba Vínculos (DP/Master): todos os funcionários do RH; os sem gerente aparecem primeiro.
function renderVinculos() {
  $('#vinBody').innerHTML = [...state.db].sort((a, b) => !!a.id - !!b.id || a.nome.localeCompare(b.nome)).map(e =>
    `<tr class="${e.id ? '' : 'warn'}"><td>${esc(e.codigo)}</td><td>${esc(e.nome)}<small>${esc(e.cargo)}</small></td><td>${esc(e.setor)}</td>
     <td>${e.id ? respHtml(e.gerente_id) : '<span class="tag warn">Sem vínculo</span>'}</td>
     <td>${e.id ? fmt(e.admissao) : '—'}</td><td>${e.id ? fmt(e.limite2) + (e.quitado_ate ? `<small class="sub">calculado · quitado até ${rotuloPeriodo(e.quitado_ate)}</small>` : '') : '—'}</td>
     <td>${can('vincular') ? btn(`data-ea="edit" data-e="${esc(key(e))}"`, e.id ? 'Editar vínculo' : 'Vincular', e.id ? 'ghost' : 'accent') : ''}</td></tr>`).join('')
    || `<tr><td class="empty" colspan="7">Nenhum funcionário ativo no RH.</td></tr>`;
}

// Unidades ligadas a um usuário (DP/Gerente). Master e RH enxergam todas, sem precisar de vínculo.
const unidadesDe = id => state.uu.filter(r => r.usuario_id === id).map(r => r.unidade).sort();
const usaUnidades = u => u.perfil === 'DP' || u.perfil === 'Gerente';

// Responsáveis possíveis no formulário de vínculo: gerentes e DPs ativos. Com um funcionário escolhido,
// só entram os que atendem a unidade dele. O DP só se liga a si mesmo (não a outro DP); o Master liga a qualquer um.
// 'manter' = responsável atual do vínculo em edição (continua na lista mesmo que a regra não o incluísse,
// para salvar o saldo sem trocar o responsável sem querer). Sem argumento, preserva a seleção atual.
function renderGerentes(manter) {
  const g = $('#empForm [name=gerente_id]'), v = g.value, un = $('#empForm').elements.unidade.value, eu = state.user;
  if (manter === undefined) manter = v;
  const ger = state.users.filter(u => u.ativo && (u.perfil === 'Gerente' || (u.perfil === 'DP' && state.uuOk))).filter(u => {
    if (u.id === manter) return true;
    if (u.perfil === 'DP' && eu.perfil === 'DP' && u.id !== eu.id) return false;
    return !(un && state.uuOk) || unidadesDe(u.id).includes(un);
  });
  g.innerHTML = ger.map(u => `<option value="${u.id}">${esc(u.nome)}${u.perfil === 'DP' ? ' (DP)' : ''}</option>`).join('')
    || '<option value="">Nenhum responsável com esta unidade</option>';
  g.value = manter;
}

// Aba Usuários (Master) e lista de gerentes ativos no cadastro de colaboradores.
function renderUsers() {
  renderGerentes();
  $('#usrBody').innerHTML = state.users.map(u => {
    const un = unidadesDe(u.id);
    const unTd = !usaUnidades(u) ? '<span class="tag s-ok">Todas</span>'
      : !state.uuOk ? '—'
      : un.length ? un.map(x => `<span class="tag s-ok">${esc(x)}</span>`).join(' ') : '<span class="tag warn">Nenhuma</span>';
    return `<tr><td>${avatar(u, 26)}${esc(u.nome)}</td><td>${esc(u.email)}</td><td>${u.perfil}</td><td>${esc(u.setor || '—')}</td>
     <td>${unTd}</td>
     <td><span class="tag ${u.ativo ? 's-ok' : 's-no'}">${u.ativo ? 'Ativo' : 'Inativo'}</span></td>
     <td>${usaUnidades(u) && state.uuOk ? btn(`data-uu="${u.id}"`, 'Unidades', 'ghost') + ' ' : ''}${btn(`data-us="${u.id}"`, 'Senha', 'ghost')}${u.id === state.user.id ? '' : ' ' + btn(`data-ua="${u.id}"`, u.ativo ? 'Inativar' : 'Reativar', u.ativo ? 'red' : 'accent')}</td></tr>`;
  }).join('');
}

// Editor de unidades de um usuário (Master): marca as unidades do cadastro do RH e salva de uma vez.
function abrirUnidades(id) {
  const u = state.users.find(x => x.id === id), minhas = new Set(unidadesDe(id));
  const todas = [...new Set([...state.db.map(e => e.setor), ...minhas])].sort();
  const f = $('#uniForm');
  f.dataset.id = id;
  $('#uniTitulo').textContent = `Unidades de ${u.nome} (${u.perfil})`;
  $('#uniLista').innerHTML = todas.map(x =>
    `<label><input type="checkbox" value="${esc(x)}" ${minhas.has(x) ? 'checked' : ''}> ${esc(x)}</label>`).join('')
    || '<p class="hint">Nenhuma unidade encontrada no cadastro do RH.</p>';
  f.hidden = false;
  f.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

/* ---------- 6. Ações ---------- */
// Redução de dias (RH/DP/Master): a justificativa é obrigatória, na tela e no banco.
const MIN_JUST = 5;
function pedidoPorId(id) {
  for (const e of team()) { const f = e.ferias.find(x => x.id === id); if (f) return { e, f }; }
}
function abrirReducao(id) {
  const x = pedidoPorId(id); if (!x) return;
  const { e, f } = x, form = $('#reduzForm');
  form.dataset.p = id; form.dataset.atual = f.dias;
  $('#redTitulo').textContent = `Reduzir dias de ${e.nome} — ${fmt(f.inicio)} (${diasTxt(f.dias)} solicitados)`;
  $('#redInfo').textContent = f.status === 'pendente'
    ? 'Ao confirmar, o pedido é aprovado já com a nova quantidade de dias e o gerente é avisado.'
    : 'A diferença de dias volta para o saldo do funcionário e o gerente é avisado.';
  form.elements.dias.max = f.dias - 1; form.elements.dias.value = ''; form.elements.just.value = '';
  validarReducao();
  form.hidden = false;
  form.scrollIntoView({ behavior: 'smooth', block: 'center' });
  form.elements.dias.focus();
}
// Só libera o botão com uma quantidade menor que a atual e a justificativa preenchida
function validarReducao() {
  const f = $('#reduzForm'), atual = +f.dataset.atual, n = +f.elements.dias.value, j = f.elements.just.value.trim();
  const diasOk = Number.isInteger(n) && n >= 1 && n < atual, justOk = j.length >= MIN_JUST;
  $('#redErr').textContent = f.elements.dias.value && !diasOk ? `A nova quantidade deve ser um número de 1 a ${atual - 1}.`
    : f.elements.just.value && !justOk ? `A justificativa precisa ter pelo menos ${MIN_JUST} caracteres.` : '';
  $('#redOk').disabled = !(diasOk && justOk);
  return diasOk && justOk;
}

// Pedido: aprovar/recusar/reduzir (RH, Master), confirmar baixa (DP), excluir (Master). A regra roda no banco.
async function acao(a, p) {
  if (a === 'red') return abrirReducao(+p);
  let j = null;
  if (a === 'no') {
    j = (prompt('Justificativa da recusa (obrigatória):') || '').trim();
    if (!j) return;
  }
  if (a === 'del' && !confirm('Excluir este pedido?')) return;
  const args = { p: +p, acao: a, j };
  if (a === 'ok') { // ano de referência escolhido por quem aprova; só envia se trocou o padrão
    const sel = document.querySelector(`select[data-ref="${p}"]`);
    if (sel && sel.value && sel.value !== sel.dataset.atual) args.p_periodo = sel.value;
  }
  run(sb.rpc('ferias_mudar_pedido', args));
}

// Funcionário: vincular/editar vínculo (DP/Master), ajustar saldo (DP/Master) e remover vínculo (Master).
// Preenche o formulário de vínculo com o funcionário escolhido (botão da tabela ou autocomplete).
function preencherVinculo(e) {
  const f = $('#empForm').elements;
  f.unidade.value = e.setor; f.codigo.value = e.codigo;
  renderGerentes(e.gerente_id || ''); // só responsáveis que atendem a unidade deste funcionário
  ['gerente_id', 'admissao', 'limite2'].forEach(n => f[n].value = e[n] || '');
  f.saldo.value = e.saldo ?? 30;
  renderQuitado(e.quitado_ate || '');
  $('#vinNome').value = `${e.nome} — cód. ${e.codigo} · ${e.setor}`;
}

// Lê dd/mm/aaaa (ou aaaa-mm-dd) e devolve aaaa-mm-dd; vazio/inválido = null
function lerData(t) {
  t = String(t || '').trim(); let m;
  if ((m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/))) t = `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t) || isNaN(parse(t))) { if (t) alert('Data inválida. Use dd/mm/aaaa.'); return null; }
  return t;
}

function acaoEmp(a, k) {
  const e = state.db.find(x => key(x) === k);
  if (a === 'edit') {
    preencherVinculo(e);
    state.tab = 'cad'; render();
    $('#empForm').scrollIntoView({ behavior: 'smooth', block: 'center' });
    return $('#empForm').elements.gerente_id.focus();
  }
  if (a === 'saldo') {
    const v = parseInt(prompt(`Novo saldo de ${e.nome} (dias):`, e.saldo), 10);
    if (!isNaN(v) && v >= 0) run(sb.from('ferias_vinculos').update({ saldo: v }).eq('id', e.id));
  }
  if (a === 'afastar') {
    const d = lerData(prompt(`Início do afastamento (INSS) de ${e.nome} (dd/mm/aaaa):`, fmt(hoje())));
    if (d) run(sb.rpc('ferias_afastar', { p_vinculo: e.id, p_inicio: d }));
  }
  if (a === 'retorno') {
    const d = lerData(prompt(`Data de retorno de ${e.nome} (dd/mm/aaaa):`, fmt(hoje())));
    if (!d) return;
    const dias = diff(d, e.afastado_desde);
    if (dias < 0) return alert('A data de retorno não pode ser anterior ao início do afastamento.');
    let reiniciar = true;
    if (dias > 180) { if (!confirm(`Afastamento de ${dias} dias (desde ${fmt(e.afastado_desde)}).\n\nO período aquisitivo será REINICIADO a partir de ${fmt(d)}. Confirmar o retorno?`)) return; }
    else {
      reiniciar = confirm(`Afastamento de ${dias} dias (até 6 meses normalmente NÃO reinicia o período).\n\nOK = reiniciar o período a partir de ${fmt(d)}\nCancelar = escolher manter o período`);
      if (!reiniciar && !confirm('Registrar o retorno SEM reiniciar o período aquisitivo?')) return;
    }
    run(sb.rpc('ferias_retornar', { p_vinculo: e.id, p_retorno: d, p_reiniciar: reiniciar }));
  }
  if (a === 'del' && confirm(`Remover o vínculo de ${e.nome}? Os pedidos de férias dele também serão apagados.`))
    run(sb.from('ferias_vinculos').delete().eq('id', e.id));
}

/* Autocomplete de funcionário (aba Vínculos): filtra state.db já carregado em memória, sem nova consulta. */
const norm = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase(); // ignora acentos/maiúsculas
const ac = { itens: [], ativo: -1 };

// Todos os termos digitados precisam aparecer em nome, código, unidade ou cargo.
function buscarFuncionarios(q) {
  const termos = norm(q).split(/\s+/).filter(Boolean);
  return state.db
    .filter(e => { const h = norm(`${e.nome} ${e.codigo} ${e.setor} ${e.cargo}`); return termos.every(t => h.includes(t)); })
    .sort((a, b) => a.nome.localeCompare(b.nome)).slice(0, 30);
}

function acFechar() {
  $('#vinLista').hidden = true; $('#vinLista').innerHTML = '';
  $('#vinNome').setAttribute('aria-expanded', 'false'); $('#vinNome').removeAttribute('aria-activedescendant');
  ac.itens = []; ac.ativo = -1;
}

function acMarcar(i) {
  const lis = $$('#vinLista li[data-i]'); if (!lis.length) return;
  ac.ativo = (i + lis.length) % lis.length;
  lis.forEach((li, n) => li.classList.toggle('on', n === ac.ativo));
  lis[ac.ativo].scrollIntoView({ block: 'nearest' });
  $('#vinNome').setAttribute('aria-activedescendant', lis[ac.ativo].id);
}

function acAbrir() {
  const q = $('#vinNome').value.trim();
  if (!q) return acFechar();
  ac.itens = buscarFuncionarios(q);
  $('#vinLista').innerHTML = ac.itens.map((e, i) =>
    `<li role="option" id="vinOpt${i}" data-i="${i}"><b>${esc(e.nome)}</b>
       <small>cód. ${esc(e.codigo)} · ${esc(e.setor)}${e.id ? ' · gerente: ' + esc(mgr(e.gerente_id)) : ' · <b>sem vínculo</b>'}</small></li>`).join('')
    || '<li class="vazio" aria-disabled="true">Nenhum funcionário encontrado</li>';
  $('#vinLista').hidden = false;
  $('#vinNome').setAttribute('aria-expanded', 'true');
  acMarcar(0);
}

function acEscolher(i) {
  const e = ac.itens[i]; if (!e) return;
  preencherVinculo(e);
  acFechar();
  $('#empForm').elements.gerente_id.focus();
}

function bindAutocomplete() {
  const inp = $('#vinNome'), lista = $('#vinLista'), f = $('#empForm').elements;
  // Digitou de novo: a escolha anterior deixa de valer até selecionar outro funcionário na lista.
  inp.oninput = () => { f.unidade.value = f.codigo.value = ''; renderGerentes(); acAbrir(); };
  inp.onfocus = () => { if (inp.value.trim() && !f.codigo.value) acAbrir(); };
  inp.onblur = acFechar; // o clique na lista usa mousedown+preventDefault, então não perde o foco antes de escolher
  inp.onkeydown = ev => {
    const aberta = !lista.hidden;
    if (ev.key === 'ArrowDown') { ev.preventDefault(); aberta ? acMarcar(ac.ativo + 1) : acAbrir(); }
    else if (ev.key === 'ArrowUp' && aberta) { ev.preventDefault(); acMarcar(ac.ativo - 1); }
    else if (ev.key === 'Enter' && aberta && ac.itens.length) { ev.preventDefault(); acEscolher(ac.ativo); }
    else if (ev.key === 'Escape' && aberta) { ev.preventDefault(); acFechar(); }
  };
  lista.onmousedown = ev => { ev.preventDefault(); const li = ev.target.closest('li[data-i]'); if (li) acEscolher(+li.dataset.i); };
  lista.onmouseover = ev => { const li = ev.target.closest('li[data-i]'); if (li) acMarcar(+li.dataset.i); };
}

function exportCsv() {
  const linhas = [['Código', 'Nome', 'Cargo', 'Setor', 'Gerente', 'Status', 'Ano aquisitivo', 'Limite 2º período', 'Saldo (dias)']]
    .concat(filtered().map(e => [e.codigo, e.nome, e.cargo, e.setor, mgr(e.gerente_id), statusOf(e), anoAquisitivoDe(e).rot, fmt(limiteExibido(e)), e.saldo]));
  const csv = '\ufeff' + linhas.map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(';')).join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  a.download = 'relatorio-ferias.csv';
  a.click();
}

// Logo de fundo, guardada na tabela config (vale para todos os usuários).
async function applyLogo() {
  const { data } = await sb.from('ferias_config').select('valor').eq('chave', 'logo').maybeSingle();
  $('#logo-bg').style.backgroundImage = data ? `url("${data.valor}")` : '';
}

/* ---------- 7. Login ---------- */
const EMAIL_KEY = 'ferias_email';
const erroLogin = msg => $('#loginErr').textContent = msg;

// Mostra as 6 bolinhas girando enquanto a tarefa roda (login, carga dos dados e desenho da tela).
async function carregando(tarefa) {
  $('#carregando').hidden = false;
  try { return await tarefa(); } finally { $('#carregando').hidden = true; }
}

// Limpa o formulário de login e recoloca o e-mail lembrado (nunca a senha).
function preencherLogin() {
  const e = localStorage.getItem(EMAIL_KEY);
  $('#loginForm').reset();
  $('#lgUser').value = e || ''; $('#lembrar').checked = !!e;
  $('#lgSenha').type = 'password';
  $('#olho').innerHTML = '<i data-lucide="eye"></i>';
  window.lucide && lucide.createIcons();
}

// Valida o perfil do usuário autenticado, carrega os dados e abre o painel.
async function entrar(uid) {
  const { data: me, error } = await sb.from('ferias_perfis').select('*').eq('id', uid).maybeSingle();
  if (error || !me || !me.ativo) {
    await sb.auth.signOut({ scope: 'local' }); // só esta sessão (não derruba o mesmo login em outro sistema)
    return erroLogin(error ? error.message : me ? 'Usuário inativo. Fale com o administrador.'
      : 'Este login ainda não tem perfil no sistema de férias. Peça ao Master.');
  }
  state.user = me; state.tab = 'geral'; state.kpi = null;
  await carregar();
  $('#whoami').textContent = `${me.nome} · ${me.perfil}`;
  $('#tabCad').hidden = !can('vincular');
  $('#export').hidden = !can('csv');
  $('#logoBtn').hidden = $('#tabUsr').hidden = !can('master');
  $('#login').hidden = true; $('#main').hidden = false;
  render(); iniciarAlertas();
}

/* ---------- 8. Eventos ---------- */
function bind() {
  $('#loginForm').onsubmit = ev => {
    ev.preventDefault(); erroLogin('');
    const f = new FormData(ev.target);
    return carregando(async () => {
      const { data, error } = await sb.auth.signInWithPassword({ email: emailDe(f.get('email')), password: f.get('senha') });
      if (error) return erroLogin(/invalid login/i.test(error.message) ? 'Usuário ou senha inválidos.' : error.message);
      $('#lembrar').checked ? localStorage.setItem(EMAIL_KEY, f.get('email')) : localStorage.removeItem(EMAIL_KEY);
      await entrar(data.user.id);
    });
  };
  // Olho: mostra/oculta a senha
  $('#olho').onclick = () => {
    const input = $('#lgSenha'), ver = input.type === 'password';
    input.type = ver ? 'text' : 'password';
    $('#olho').innerHTML = `<i data-lucide="${ver ? 'eye-off' : 'eye'}"></i>`;
    $('#olho').setAttribute('aria-label', ver ? 'Ocultar senha' : 'Mostrar senha');
    lucide.createIcons();
  };
  // Foto do próprio usuário: clicar no círculo escolhe a imagem; o × remove
  $('#meAvatar').onclick = () => $('#fotoFile').click();
  $('#fotoFile').onchange = async ev => {
    const arq = ev.target.files[0]; ev.target.value = '';
    if (!arq) return;
    try { await salvarFoto(await reduzirFoto(arq)); } catch (e) { alert(e.message); }
  };
  $('#meAvatarX').onclick = () => confirm('Remover a sua foto?') && salvarFoto(null);
  $('#logout').onclick = async () => {
    await sb.auth.signOut({ scope: 'local' }); // só esta sessão (não derruba o mesmo login em outro sistema)
    pararAlertas(); state.user = null; state.alertas = []; sinoAberto(false); preencherLogin();
    $('#main').hidden = true; $('#login').hidden = false;
  };

  $$('[data-tab]').forEach(b => b.onclick = () => { state.tab = b.dataset.tab; render(); });
  ['#q', '#fSetor', '#fStatus'].forEach(s => $(s).oninput = renderTable);
  $('#kpiChip').onclick = () => { state.kpi = null; render(); };
  $('#export').onclick = exportCsv;
  $('#kpis').onclick = ev => {
    const c = ev.target.closest('[data-k]'); if (!c) return;
    if (c.dataset.k === 'pend') { state.tab = 'solic'; state.kpi = null; }
    else { state.kpi = state.kpi === c.dataset.k ? null : c.dataset.k; state.tab = 'geral'; }
    render();
  };
  [$('#tbody'), $('#vinBody')].forEach(t => t.onclick = ev => { const b = ev.target.closest('[data-ea]'); if (b) acaoEmp(b.dataset.ea, b.dataset.e); });
  $('#reqBody').onclick = ev => { const b = ev.target.closest('[data-act]'); if (b) acao(b.dataset.act, b.dataset.p); };

  // Redução de dias com justificativa obrigatória
  $('#reduzForm').oninput = validarReducao;
  $('#redCancelar').onclick = () => { $('#reduzForm').hidden = true; };
  $('#reduzForm').onsubmit = async ev => {
    ev.preventDefault();
    const f = ev.target;
    if (!validarReducao()) return alert(`Informe a nova quantidade de dias (menor que a atual) e a justificativa da redução (mínimo de ${MIN_JUST} caracteres).`);
    const x = pedidoPorId(+f.dataset.p), novo = +f.elements.dias.value;
    if (!confirm(`${x ? x.e.nome + ': ' : ''}reduzir de ${f.dataset.atual} para ${novo} dias${x && x.f.status === 'pendente' ? ' e aprovar' : ''}?`)) return;
    if (await run(sb.rpc('ferias_mudar_pedido', { p: +f.dataset.p, acao: 'reduzir', j: f.elements.just.value.trim(), p_dias: novo }))) f.hidden = true;
  };

  // Sino de alertas
  $('#sino').onclick = () => sinoAberto($('#sinoPainel').hidden);
  $('#sinoTodas').onclick = () => marcarLidas(null);
  $('#sinoLista').onclick = ev => {
    const ver = ev.target.closest('[data-al-ver]'), lida = ev.target.closest('[data-al-lida]');
    if (ver) irParaSolicitacao(+ver.dataset.p, +ver.dataset.alVer);
    else if (lida) marcarLidas([+lida.dataset.alLida]);
  };
  // composedPath() guarda o caminho do clique mesmo que o botão clicado já tenha saído da página (lista redesenhada)
  document.addEventListener('click', ev => { if (!$('#sinoPainel').hidden && !ev.composedPath().includes($('.sino-wrap'))) sinoAberto(false); });
  document.addEventListener('keydown', ev => { if (ev.key === 'Escape') sinoAberto(false); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) carregarAlertas(); });

  // Novo pedido (Gerente/Master)
  $('#reqForm').onsubmit = async ev => {
    ev.preventDefault();
    const fd = new FormData(ev.target), e = state.db.find(x => x.id == fd.get('emp'));
    if (!e) return alert('Escolha o colaborador na lista (digite o nome e clique no resultado).');
    const f = { vinculo_id: e.id, inicio: fd.get('inicio'), dias: +fd.get('dias'), abono: fd.has('abono') };
    if (regraGerente()) {
      const min = inicioMinimoGerente();
      if (!f.inicio || f.inicio < min)
        return alert(`Data não permitida.\n\nHoje é ${fmt(hoje())}: o gerente só pode solicitar férias a partir de ${fmt(min)}.\n\n`
          + 'Regra: até o dia 15 libera o mês seguinte; a partir do dia 16, somente do 2º mês seguinte em diante.');
    }
    if (state.refOk && fd.get('periodo') && !regraGerente()) f.periodo_inicio = fd.get('periodo'); // ano de referência (o Gerente não envia: o padrão vem do banco)
    if (f.inicio < hoje()) return alert('A data de início não pode estar no passado.');
    if (custo(f) > disponivel(e)) return alert(`Saldo livre insuficiente (${disponivel(e)} dias).`);
    if (await run(sb.from('ferias_pedidos').insert(f))) ev.target.reset();
  };

  // Lançamento direto de férias já realizadas (RH/Master; o DP só solicita): sem aprovação, aceita datas passadas
  $('#lancForm').onsubmit = async ev => {
    ev.preventDefault();
    const fd = new FormData(ev.target);
    if (!fd.get('emp')) return alert('Escolha o colaborador na lista (digite o nome e clique no resultado).');
    if (await run(sb.rpc('ferias_lancar', { p_vinculo: +fd.get('emp'), p_inicio: fd.get('inicio'), p_dias: +fd.get('dias'),
        p_abono: fd.has('abono'), p_descontar: fd.has('descontar'),
        ...(state.refOk && fd.get('periodo') ? { p_periodo: fd.get('periodo') } : {}) }))) ev.target.reset();
  };

  // Vínculo funcionário ↔ gerente (DP e Master); o funcionário vem do banco de RH
  bindAutocomplete(); bindEmpBusca();
  $('#empForm').onreset = () => { ['unidade', 'codigo'].forEach(n => $('#empForm').elements[n].value = ''); $('#vinNome').value = ''; acFechar(); renderGerentes(); };
  $('#empForm').onsubmit = async ev => {
    ev.preventDefault();
    const d = Object.fromEntries(new FormData(ev.target));
    if (!d.codigo) return alert('Escolha um funcionário: busque pelo nome/código e selecione na lista, ou use o botão "Vincular" da tabela.');
    if (state.uuOk && !unidadesDe(d.gerente_id).includes(d.unidade))
      return alert(`Este gerente não atende a unidade ${d.unidade}.\n\nPeça ao Master para ligar a unidade ao gerente em "Usuários do Sistema".`);
    d.saldo = +d.saldo;
    if (state.quitOk) d.quitado_ate = d.quitado_ate || null; else delete d.quitado_ate; // sem a migração 5 o campo não existe no banco
    if (await run(sb.from('ferias_vinculos').upsert(d, { onConflict: 'unidade,codigo' }))) ev.target.reset();
  };

  // Criar usuário (login novo + senha) ou liberar acesso a um login que já existe (Master)
  $('#usrForm').onsubmit = async ev => {
    ev.preventDefault();
    const d = Object.fromEntries(new FormData(ev.target));
    if (await usuarios({ acao: 'salvar', ...d, email: emailDe(d.email) })) ev.target.reset();
  };
  // Unidades do usuário (Master): grava tudo de uma vez pela função do banco (atômica)
  $('#uniForm').onsubmit = async ev => {
    ev.preventDefault();
    const unidades = [...$$('#uniLista input:checked')].map(i => i.value);
    if (await run(sb.rpc('ferias_definir_unidades', { p_usuario: ev.target.dataset.id, p_unidades: unidades }))) ev.target.hidden = true;
  };
  $('#uniCancelar').onclick = () => { $('#uniForm').hidden = true; };
  // Trocar senha e inativar/reativar usuário (Master): o RLS bloqueia o acesso inativo na hora.
  $('#usrBody').onclick = ev => {
    const b = ev.target.closest('[data-ua],[data-us],[data-uu]'); if (!b) return;
    if (b.dataset.uu) return abrirUnidades(b.dataset.uu);
    if (b.dataset.us) {
      const senha = prompt('Nova senha (mínimo 6 caracteres):');
      return senha && usuarios({ acao: 'senha', id: b.dataset.us, senha });
    }
    const u = state.users.find(x => x.id === b.dataset.ua);
    if (u.ativo && !confirm(`Inativar ${u.nome}? Esta pessoa não poderá mais entrar no sistema.`)) return;
    run(sb.from('ferias_perfis').update({ ativo: !u.ativo }).eq('id', u.id));
  };

  // Logo de fundo (só o Master vê o botão)
  $('#logoFile').onchange = ev => {
    const file = ev.target.files[0]; if (!file) return;
    if (file.size > 5e5) return alert('Use uma imagem de até 500 KB.');
    const r = new FileReader();
    r.onload = async () => {
      const { error } = await sb.from('ferias_config').upsert({ chave: 'logo', valor: r.result });
      error ? alert(error.message) : applyLogo();
    };
    r.readAsDataURL(file);
  };
}

// Último período quitado (aba Vínculos): informado uma vez; depois o sistema avança sozinho a cada baixa/lançamento
// e o limite é calculado: fim do próximo período aquisitivo + 12 meses (ex.: quitado 2023/2024 → limite 30/06/2026).
const limiteDeQuitado = q => addDays(addMeses(q, 36), -1);
function renderQuitado(valor) {
  const f = $('#empForm').elements, sel = f.quitado_ate;
  sel.closest('label').hidden = $('#quitHint').hidden = !state.quitOk;
  if (!state.quitOk) return;
  const ps = f.admissao.value ? periodosDe({ admissao: f.admissao.value }, hoje()).filter(p => p.completo).reverse() : [];
  sel.innerHTML = '<option value="">Não informado (digitar o limite)</option>'
    + ps.map(p => `<option value="${p.ini}">${rotuloPeriodo(p.ini)}</option>`).join('');
  sel.value = [...sel.options].some(o => o.value === valor) ? valor : '';
  aplicarQuitado();
}
function aplicarQuitado() {
  const f = $('#empForm').elements, q = f.quitado_ate.value;
  f.limite2.readOnly = !!q;
  if (q) f.limite2.value = limiteDeQuitado(q);
}
function bindQuitado() {
  const f = $('#empForm');
  f.elements.quitado_ate.onchange = aplicarQuitado;
  f.elements.admissao.addEventListener('change', () => renderQuitado(f.elements.quitado_ate.value));
  f.addEventListener('reset', () => setTimeout(() => renderQuitado(''), 0));
}

/* ---------- Período aquisitivo (ano de referência das férias) ---------- */
// Cada período começa na admissão + n anos. As férias podem ser tiradas depois, mas pertencem ao período em que
// o direito foi adquirido (ex.: direito desde 01/07/2026, férias em 01/01/2027, referentes a 2025/2026).
// No pedido guardamos a data de início do período (periodo_inicio); a tela mostra "2025/2026".
function rotuloPeriodo(ini) {
  const a = ini.slice(0, 4), b = addDays(addMeses(ini, 12), -1).slice(0, 4);
  return a === b ? a : `${a}/${b}`;
}
// Períodos a partir do próximo a quitar (quitado + 12 meses): vale também depois de um retorno de afastamento, quando o período reinicia
function periodosAPartir(prox, ate) {
  let n = 0;
  while (n < 80 && addMeses(prox, 12 * (n + 1)) <= ate) n++;
  return Array.from({ length: Math.max(1, n) }, (_, k) => { const ini = addMeses(prox, 12 * k); return { ini, completo: addMeses(ini, 12) <= ate }; });
}
// Períodos da admissão até o último completo na data informada (no mínimo o 1º, mesmo em curso)
function periodosDe(e, ate) {
  let n = 0;
  while (n < 80 && addMeses(e.admissao, 12 * (n + 1)) <= ate) n++;
  return Array.from({ length: Math.max(1, n) }, (_, k) => {
    const ini = addMeses(e.admissao, 12 * k);
    return { ini, completo: addMeses(ini, 12) <= ate };
  });
}
// Preenche o campo "Período aquisitivo" dos formulários de solicitação e de lançamento (padrão: o último completo)
function renderPeriodos() {
  $('#empForm').elements.quitado_ate.closest('label').hidden = $('#quitHint').hidden = !state.quitOk; // campo só com a migração 5
  ['#reqForm', '#lancForm'].forEach(id => {
    const f = $(id), sel = f.elements.periodo;
    sel.closest('label').hidden = !state.refOk || (id === '#reqForm' && state.user.perfil === 'Gerente'); // Gerente não vê o campo
    sel.disabled = state.user.perfil !== 'RH'; // período automático (próximo não quitado); só o RH escolhe — para os outros perfis é só visual
    const e = state.db.find(x => x.id == f.elements.emp.value);
    if (!state.refOk || !e) { sel.innerHTML = ''; return; }
    const ate = f.elements.inicio.value || hoje();
    let ps = periodosDe(e, ate);
    const antes = sel.value;
    if (e.quitado_ate) { // já há período quitado: só os ainda não quitados; o padrão é o mais antigo (o próximo a quitar)
      ps = periodosAPartir(addMeses(e.quitado_ate, 12), ate);
    }
    sel.innerHTML = [...ps].reverse().map(p => `<option value="${p.ini}">${rotuloPeriodo(p.ini)}${p.completo ? '' : ' — em curso'}</option>`).join('');
    sel.value = sel.dataset.manual && [...sel.options].some(o => o.value === antes) ? antes : (e.quitado_ate ? ps[0] : ps[ps.length - 1]).ini;
  });
}
function bindPeriodos() {
  ['#reqForm', '#lancForm'].forEach(id => {
    const f = $(id);
    f.elements.periodo.onchange = () => { f.elements.periodo.dataset.manual = '1'; };
    f.elements.emp.onchange = () => { delete f.elements.periodo.dataset.manual; renderPeriodos(); };
    f.elements.inicio.oninput = renderPeriodos;
    f.addEventListener('reset', () => setTimeout(() => { delete f.elements.periodo.dataset.manual; renderPeriodos(); }));
  });
}

/* ---------- 10. Painel de análise ---------- */
// Visão para todos os perfis (o Gerente enxerga só a própria equipe, via team()). Só leitura: usa os dados já
// carregados em state.db, sem nova consulta e sem mudar o banco. Pode ser baixada em Excel (.xlsx).
const ana = { meses: 6, modo: 'com', setor: '' };
// No painel o limite aparece sempre com a folga de 60 dias (real − 60), para todos os perfis, igual ao "Vence em X dias".
const limiteAna = e => addDays(e.limite2, -FOLGA);
const PED_ATIVOS = ['pendente', 'aprovada', 'confirmada']; // recusadas não contam

// Soma meses mantendo o dia (31/01 + 1 mês = 28/02, e não 03/03)
function addMeses(s, n) {
  const d = parse(s), dia = d.getDate();
  d.setDate(1); d.setMonth(d.getMonth() + n);
  d.setDate(Math.min(dia, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()));
  return iso(d);
}
const tempoDe = dias => dias < 31 ? `${dias} d` : dias < 365 ? `${Math.floor(dias / 30)} meses`
  : `${Math.floor(dias / 365)} ${Math.floor(dias / 365) === 1 ? 'ano' : 'anos'}`;

// Linhas do painel: [{ e, prog, dias, direito, completou, sobra }] já ordenadas por prioridade.
// direito = fim do período aquisitivo a quitar (a partir das últimas férias lançadas); quem completou há mais tempo vem primeiro; empate pelo vencimento do 2º período.
function analiseDados() {
  const ini = hoje(), lim = addMeses(ini, ana.meses);
  const base = team().filter(e => !e.afastado_desde && (!ana.setor || e.setor === ana.setor)).map(e => {
    const prog = e.ferias.filter(f => PED_ATIVOS.includes(f.status) && f.inicio <= lim && fim(f) >= ini)
      .sort((a, b) => a.inicio.localeCompare(b.inicio));
    const direito = direitoDesde(e);
    return { e, prog, dias: prog.reduce((t, f) => t + f.dias, 0), direito, completou: direito <= ini, sobra: disponivel(e) };
  }).sort((a, b) => a.direito.localeCompare(b.direito) || a.e.limite2.localeCompare(b.e.limite2) || a.e.nome.localeCompare(b.e.nome));
  const linhas = base.filter(x => ana.modo === 'todos' || (ana.modo === 'com' ? x.prog.length : !x.prog.length && x.sobra > 0));
  // colaboradores em férias em cada mês da janela
  const meses = [];
  for (let m = parse(ini.slice(0, 8) + '01'); iso(m) <= lim; m.setMonth(m.getMonth() + 1)) {
    const a = iso(m), b = iso(new Date(m.getFullYear(), m.getMonth() + 1, 0));
    const quem = base.filter(x => x.prog.some(f => f.inicio <= b && fim(f) >= a));
    meses.push({ a, rot: m.toLocaleDateString('pt-BR', { month: 'short', year: '2-digit' }).replace('.', ''), n: quem.length });
  }
  const sobram = x => x.dias > 0 && x.dias < 30 && x.sobra > 0;
  return { ini, lim, base, linhas, meses, sobram,
    resumo: { total: base.length, com: base.filter(x => x.prog.length).length, dias: base.reduce((t, x) => t + x.dias, 0),
      sobra: base.reduce((t, x) => t + x.sobra, 0), semProg: base.filter(x => !x.prog.length && x.sobra > 0).length } };
}

const periodosHtml = x => x.prog.length ? x.prog.map(f =>
  `<div class="per">${fmt(f.inicio)} → ${fmt(fim(f))} <span class="tag ${REQ_LABEL[f.status][1]}">${REQ_LABEL[f.status][0]}</span>${refVisivel(f) ? ` <small class="mudo">ref. ${rotuloPeriodo(f.periodo_inicio)}</small>` : ''}</div>`).join('') : '<span class="mudo">Sem férias no período</span>';

function renderAnalise() {
  if (!state.user) return;
  const sel = $('#anaSetor'), setores = [...new Set(team().map(e => e.setor))].sort();
  if (sel.dataset.n !== String(setores.length)) { fillSelect(sel, setores, 'Todas as unidades'); sel.dataset.n = setores.length; }
  const d = analiseDados(), r = d.resumo;
  $('#ana .scroll table').classList.toggle('sem-ano', state.user.perfil === 'Gerente'); // Gerente não vê o ano aquisitivo
  $('#anaPeriodo').textContent = `Período analisado: ${fmt(d.ini)} a ${fmt(d.lim)} (${ana.meses} ${ana.meses === 1 ? 'mês' : 'meses'}).`;
  $('#anaKpis').innerHTML = [
    ['users', 'Colaboradores analisados', r.total], ['sun', 'Com férias no período', r.com],
    ['calendar-check', 'Dias de férias programados', r.dias], ['hourglass', 'Dias disponíveis (soma dos saldos)', r.sobra],
    ['user-x', 'Sem férias e com saldo', r.semProg]].map(([i, t, n]) =>
    `<div class="glass kpi estatico"><span><i data-lucide="${i}"></i>${t}</span><b>${n}</b></div>`).join('');
  const max = Math.max(1, ...d.meses.map(m => m.n));
  $('#anaGraf').innerHTML = d.meses.map(m =>
    `<div class="mes" title="${m.n} colaborador(es) em férias em ${m.rot}"><b>${m.n}</b><span class="col"><i style="height:${Math.round(m.n / max * 100)}%"></i></span><small>${m.rot}</small></div>`).join('');
  $('#anaBody').innerHTML = d.linhas.map((x, i) => {
    const e = x.e, u = urgencia(e), esc2 = Math.max(30, x.dias + x.sobra);
    const nota = d.sobram(x) ? `<span class="tag warn">Sobram ${x.sobra} d</span>`
      : !x.prog.length && x.sobra > 0 ? '<span class="tag pend">Sem programação</span>' : '';
    return `<tr><td>${i + 1}</td><td>${esc(e.nome)}<small class="sub">${esc(e.setor)} · ${esc(e.cargo || '')}</small></td>
      <td>${x.completou ? `${fmt(x.direito)}<small class="sub">há ${tempoDe(diff(d.ini, x.direito))}</small>`
        : `<span class="mudo">Em ${fmt(x.direito)}</span><small class="sub">período em curso</small>`}</td>
      <td>${anoAquisitivoHtml(e)}</td><td>${periodosHtml(x)}</td>
      <td><b>${x.dias}</b> d<span class="barra" title="${x.dias} dias programados · ${x.sobra} disponíveis">
        <i class="prog" style="width:${x.dias / esc2 * 100}%"></i><i class="sobra" style="width:${x.sobra / esc2 * 100}%"></i></span></td>
      <td><b>${x.sobra}</b> d ${nota}</td>
      <td>${fmt(limiteAna(e))} ${urgTag(u)}</td></tr>`;
  }).join('') || '<tr><td colspan="8" class="mudo">Nenhum colaborador neste filtro.</td></tr>';
  window.lucide && lucide.createIcons();
}

function bindAnalise() {
  $('#anaMeses').oninput = ev => { const n = parseInt(ev.target.value, 10); if (n >= 1 && n <= 36) { ana.meses = n; renderAnalise(); } };
  $('#anaModo').onchange = ev => { ana.modo = ev.target.value; renderAnalise(); };
  $('#anaSetor').onchange = ev => { ana.setor = ev.target.value; renderAnalise(); };
  $('#anaExport').onclick = exportarAnalise;
}

/* ---- Exportação em Excel (.xlsx) sem biblioteca: planilha XML + ZIP sem compressão ---- */
const xmlEsc = s => String(s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const colXlsx = n => { let s = ''; for (n++; n > 0; n = Math.floor((n - 1) / 26)) s += String.fromCharCode(65 + (n - 1) % 26); return s; };
const serialData = s => { const [a, m, d] = s.split('-').map(Number); return Date.UTC(a, m - 1, d) / DAY + 25569; };

// celula: texto | número | { d: 'AAAA-MM-DD' } (data de verdade). estilos: 1 = cabeçalho, 2 = data, 3 = título
function folhaXml({ linhas, larguras, congelar, filtro }) {
  const cel = (c, r, k, estilo) => {
    const ref = colXlsx(k) + (r + 1);
    if (c === null || c === undefined || c === '') return '';
    if (c && c.d) return `<c r="${ref}" s="2"><v>${serialData(c.d)}</v></c>`;
    if (typeof c === 'number') return `<c r="${ref}"${estilo ? ` s="${estilo}"` : ''}><v>${c}</v></c>`;
    return `<c r="${ref}"${estilo ? ` s="${estilo}"` : ''} t="inlineStr"><is><t xml:space="preserve">${xmlEsc(c)}</t></is></c>`;
  };
  const rows = linhas.map((l, r) => {
    const estilo = l.estilo || 0;
    return `<row r="${r + 1}">${(l.c || l).map((c, k) => cel(c, r, k, estilo)).join('')}</row>`;
  }).join('');
  const ult = colXlsx(Math.max(...linhas.map(l => (l.c || l).length)) - 1) + linhas.length;
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + `<sheetViews><sheetView workbookViewId="0">${congelar ? '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>' : ''}</sheetView></sheetViews>`
    + `<cols>${larguras.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>`
    + `<sheetData>${rows}</sheetData>${filtro ? `<autoFilter ref="A1:${ult}"/>` : ''}</worksheet>`;
}

function zipSemCompressao(arqs) {
  const enc = new TextEncoder(), tab = [];
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; tab[n] = c >>> 0; }
  const crc = b => { let c = -1; for (let i = 0; i < b.length; i++) c = tab[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; };
  const locais = [], centrais = []; let pos = 0;
  arqs.forEach(({ nome, texto }) => {
    const n = enc.encode(nome), dados = enc.encode(texto), c = crc(dados);
    const lh = new DataView(new ArrayBuffer(30)), ch = new DataView(new ArrayBuffer(46));
    [[0, 0x04034b50, 4], [4, 20, 2], [6, 0x0800, 2], [8, 0, 2], [10, 0, 2], [12, 33, 2], [14, c, 4], [18, dados.length, 4], [22, dados.length, 4], [26, n.length, 2], [28, 0, 2]]
      .forEach(([o, v, t]) => t === 4 ? lh.setUint32(o, v, true) : lh.setUint16(o, v, true));
    [[0, 0x02014b50, 4], [4, 20, 2], [6, 20, 2], [8, 0x0800, 2], [10, 0, 2], [12, 0, 2], [14, 33, 2], [16, c, 4], [20, dados.length, 4], [24, dados.length, 4],
      [28, n.length, 2], [30, 0, 2], [32, 0, 2], [34, 0, 2], [36, 0, 2], [38, 0, 4], [42, pos, 4]]
      .forEach(([o, v, t]) => t === 4 ? ch.setUint32(o, v, true) : ch.setUint16(o, v, true));
    locais.push(new Uint8Array(lh.buffer), n, dados); centrais.push(new Uint8Array(ch.buffer), n);
    pos += 30 + n.length + dados.length;
  });
  const tamC = centrais.reduce((t, p) => t + p.length, 0), fim = new DataView(new ArrayBuffer(22));
  [[0, 0x06054b50, 4], [4, 0, 2], [6, 0, 2], [8, arqs.length, 2], [10, arqs.length, 2], [12, tamC, 4], [16, pos, 4], [20, 0, 2]]
    .forEach(([o, v, t]) => t === 4 ? fim.setUint32(o, v, true) : fim.setUint16(o, v, true));
  return new Blob([...locais, ...centrais, new Uint8Array(fim.buffer)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}

function xlsxBlob(folhas) {
  const X = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>', NS = 'http://schemas.openxmlformats.org/';
  const nomes = folhas.map(f => f.nome);
  return zipSemCompressao([
    { nome: '[Content_Types].xml', texto: `${X}<Types xmlns="${NS}package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${folhas.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>` },
    { nome: '_rels/.rels', texto: `${X}<Relationships xmlns="${NS}package/2006/relationships"><Relationship Id="rId1" Type="${NS}officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    { nome: 'xl/workbook.xml', texto: `${X}<workbook xmlns="${NS}spreadsheetml/2006/main" xmlns:r="${NS}officeDocument/2006/relationships"><sheets>${nomes.map((n, i) => `<sheet name="${xmlEsc(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets>${folhas.some(f => f.filtro) ? `<definedNames>${folhas.map((f, i) => f.filtro ? `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">'${xmlEsc(f.nome)}'!$A$1:$${colXlsx((f.linhas[0].c || f.linhas[0]).length - 1)}$${f.linhas.length}</definedName>` : '').join('')}</definedNames>` : ''}</workbook>` },
    { nome: 'xl/_rels/workbook.xml.rels', texto: `${X}<Relationships xmlns="${NS}package/2006/relationships">${folhas.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${NS}officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${folhas.length + 1}" Type="${NS}officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
    { nome: 'xl/styles.xml', texto: `${X}<styleSheet xmlns="${NS}spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF6C56B"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="left"/></xf><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs></styleSheet>` },
    ...folhas.map((f, i) => ({ nome: `xl/worksheets/sheet${i + 1}.xml`, texto: folhaXml(f) })),
  ]);
}

function exportarAnalise() {
  // Gerente: a coluna "Ano aquisitivo" (índice 9) não existe na planilha dele
  const semAno = ls => state.user.perfil !== 'Gerente' ? ls : ls.map(l => { if (l.c) return { ...l, c: l.c.filter((_, i) => i !== 9) }; return l.filter((_, i) => i !== 9); });
  const d = analiseDados(), r = d.resumo, modos = { com: 'Com férias no período', sem: 'Sem férias no período (com saldo)', todos: 'Todos' };
  const cab = { estilo: 1, c: ['Prioridade', 'Código', 'Colaborador', 'Cargo', 'Unidade', 'Responsável', 'Admissão', 'Direito às férias desde', 'Já tem direito?', 'Ano aquisitivo',
    'Limite 2º período', 'Saldo atual (dias)', 'Dias programados no período', 'Períodos programados', 'Situação dos pedidos', 'Disponível após as férias (dias)', 'Observação'] };
  const dados = d.linhas.map((x, i) => [i + 1, x.e.codigo, x.e.nome, x.e.cargo || '', x.e.setor, mgr(x.e.gerente_id), { d: x.e.admissao }, { d: x.direito },
    x.completou ? 'Sim' : 'Não', anoAquisitivoDe(x.e).rot, { d: limiteAna(x.e) }, x.e.saldo, x.dias,
    x.prog.map(f => `${fmt(f.inicio)} a ${fmt(fim(f))} (${f.dias} d)${refVisivel(f) ? ' ref. ' + rotuloPeriodo(f.periodo_inicio) : ''}`).join(' | ') || 'Sem férias no período',
    x.prog.map(f => REQ_LABEL[f.status][0]).join(' | '), x.sobra,
    d.sobram(x) ? `Sobram ${x.sobra} dias` : !x.prog.length && x.sobra > 0 ? 'Sem programação' : '']);
  const resumo = [{ estilo: 3, c: ['Painel de análise de férias'] }, [],
    ['Gerado em', { d: hoje() }], ['Período analisado', `${fmt(d.ini)} a ${fmt(d.lim)} (${ana.meses} meses)`],
    ['Exibição', modos[ana.modo]], ['Unidade', ana.setor || 'Todas'], ['Perfil', state.user.perfil], [],
    { estilo: 3, c: ['Totais (todos da unidade filtrada)'] },
    ['Colaboradores analisados', r.total], ['Com férias no período', r.com], ['Dias de férias programados', r.dias],
    ['Dias disponíveis (soma dos saldos)', r.sobra], ['Sem férias e com saldo', r.semProg], [],
    { estilo: 3, c: ['Colaboradores em férias por mês'] }, ...d.meses.map(m => [m.rot, m.n])];
  const blob = xlsxBlob([
    { nome: 'Análise', linhas: semAno([cab, ...dados]), larguras: semAno([[11, 9, 30, 22, 14, 22, 12, 16, 12, 15, 14, 12, 14, 42, 30, 16, 20]])[0], congelar: true, filtro: true },
    { nome: 'Resumo', linhas: resumo, larguras: [38, 34] }]);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = `analise-ferias-${hoje()}.xlsx`; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1e4);
}

/* ---------- 9. Início: sempre abre na tela de login ---------- */
(async () => {
  bind(); bindAnalise(); bindPeriodos(); bindQuitado(); preencherLogin(); applyLogo();
  window.lucide && lucide.createIcons();
})();
