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

const STATUS = ['Em Férias', 'Retornando em Breve', 'Férias Agendadas', 'Aguardando Aprovação', 'Ativo / Trabalhando'];
const STATUS_CLS = ['ferias', 'retorno', 'agendada', 'pend', 'ativo'];
const REQ_LABEL = { pendente: ['Aguardando Aprovação', 'pend'], aprovada: ['Aguardando Baixa DP', 'retorno'],
  confirmada: ['Férias Agendadas', 'agendada'], recusada: ['Recusada', 'no'] };

// uu = unidades de cada usuário DP/Gerente ({usuario_id, unidade}); uuOk = migracao_unidades.sql já foi aplicada no banco
// alertas = sino (ferias_alertas do usuário logado); alertasOk = migracao_alertas.sql já foi aplicada no banco
const state = { user: null, tab: 'geral', kpi: null, db: [], users: [], uu: [], uuOk: false, alertas: [], alertasOk: false };

// Permissões por ação (perfis autorizados). 'master' = logo, usuários e exclusões.
// A regra real fica no banco (RLS e funções); aqui só decide o que a tela mostra.
const CAN = { criar: ['Gerente', 'DP', 'Master'], aprovar: ['RH', 'DP', 'Master'], baixa: ['DP', 'RH', 'Master'],
  vincular: ['DP', 'RH', 'Master'], saldo: ['DP', 'RH', 'Master'], csv: ['DP', 'RH', 'Master'], lancar: ['DP', 'RH', 'Master'], master: ['Master'] };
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
  const [c, p, u, uu, al] = await Promise.all([
    sb.rpc('ferias_colaboradores'),
    sb.from('ferias_pedidos').select('*'),
    sb.from('ferias_perfis').select('*').order('nome'),
    sb.from('ferias_usuario_unidades').select('*'),
    sb.from('ferias_alertas').select('*').order('criado_em', { ascending: false }).limit(50),
  ]);
  const err = c.error || p.error || u.error;
  if (err) return alert(err.message);
  // tolerante: se uma migração ainda não rodou, o sistema segue funcionando sem essa parte
  state.uuOk = !uu.error; state.uu = uu.error ? [] : uu.data;
  state.alertasOk = !al.error; state.alertas = al.error ? [] : al.data;
  // traduz as colunas do RH para os nomes usados na tela (unidade = setor, função = cargo)
  state.db = c.data.map(r => ({ id: r.vinculo_id, codigo: r.codigo, nome: r.nome, cargo: r.funcao, setor: r.unidade,
    gerente_id: r.gerente_id, admissao: r.admissao, limite2: r.limite2, saldo: r.saldo,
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
  const periodo = d.inicio ? `${fmt(d.inicio)} a ${fmt(addDays(d.inicio, d.dias - 1))} (${diasTxt(d.dias)}${d.abono ? ' + abono' : ''})` : '';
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
  if (e.saldo <= 0) return null;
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

// 1ª férias: sem pedidos, saldo e 12 meses de casa.
const podeSair = e => !e.ferias.length && e.saldo > 0 && diff(hoje(), e.admissao) >= 365;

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
  aviso.hidden = !g && !dp;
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
  renderBanner(); renderKpis(); renderFilters(); renderTable(); renderRequests(); renderVinculos(); renderUsers();
  $$('[data-panel]').forEach(s => s.hidden = s.id !== state.tab);
  $$('[data-tab]').forEach(b => b.classList.toggle('on', b.dataset.tab === state.tab));
  $('#reqForm').hidden = !can('criar') || !paraSolicitar().length; // DP sem funcionário vinculado não tem o que solicitar
  $('#lancForm').hidden = !can('lancar');
  aplicarRegraData(); renderFoto(); renderSino();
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
  $('#lancForm [name=emp]').innerHTML = team().map(opt).join('');
  $('#reqForm [name=emp]').innerHTML = paraSolicitar().map(opt).join('');
}
// Quem pode ter férias solicitadas por este usuário: o DP só pede para os funcionários vinculados a ele.
const paraSolicitar = () => team().filter(e => state.user.perfil !== 'DP' || e.gerente_id === state.user.id);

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
  can('master') ? btn(`data-ea="del" data-e="${esc(key(e))}"`, 'Remover vínculo', 'red') : ''].join(' ');

function renderTable() {
  const extra = state.user.perfil !== 'Gerente'; // colunas extras (código e ações) fora do perfil Gerente
  $('#thead').innerHTML = `<tr>${extra ? '<th>Cód.</th>' : ''}<th>Colaborador</th><th>Unidade</th><th>Responsável</th><th>Status</th><th>Limite 2º período</th><th>Saldo</th>${extra ? '<th>Ações</th>' : ''}</tr>`;
  const rows = filtered().sort((a, b) => ((urgencia(a) || {}).dias ?? 1e9) - ((urgencia(b) || {}).dias ?? 1e9));
  $('#tbody').innerHTML = rows.map(e => {
    const u = urgencia(e), s = statusOf(e);
    return `<tr class="${u ? u.nivel : ''}">${extra ? `<td>${e.codigo}</td>` : ''}
      <td>${esc(e.nome)}<small>${esc(e.cargo)}</small></td><td>${esc(e.setor)}</td><td>${respHtml(e.gerente_id)}</td>
      <td><span class="tag s-${STATUS_CLS[STATUS.indexOf(s)]}">${s}</span>${podeSair(e) && !u ? ' <span class="tag info">Já pode sair de férias</span>' : ''}</td>
      <td>${fmt(limiteExibido(e))} ${urgTag(u)}</td><td>${e.saldo} d</td>${extra ? `<td>${acoesEmp(e)}</td>` : ''}</tr>`;
  }).join('') || `<tr><td class="empty" colspan="8">Nenhum colaborador encontrado.</td></tr>`;
}

function renderRequests() {
  const p = state.user.perfil;
  const reqs = team().flatMap(e => e.ferias.map(f => ({ e, f })))
    .sort((a, b) => b.f.inicio.localeCompare(a.f.inicio));
  $('#reqBody').innerHTML = reqs.map(({ e, f }) => {
    const [label, cls] = REQ_LABEL[f.status];
    const b = (a, txt, c) => btn(`data-act="${a}" data-p="${f.id}"`, txt, c);
    const acoes = [
      f.status === 'pendente' && can('aprovar') ? b('ok', 'Aprovar', 'accent') + ' ' + b('no', 'Recusar', 'red') : '',
      f.status === 'aprovada' && can('baixa') ? b('fim', 'Confirmar baixa', 'accent') : '',
      // RH, DP e Master podem reduzir os dias (faltas não justificadas), com justificativa obrigatória
      can('aprovar') && f.status !== 'recusada' && f.dias > 1 ? b('red', 'Reduzir dias', 'ghost') : '',
      can('master') ? b('del', 'Excluir', 'red') : ''].join(' ');
    const reduzido = f.dias_original && f.dias_original !== f.dias
      ? `<small class="reduzido">Reduzido de ${f.dias_original} para ${f.dias} dias — ${esc(f.reducao_justificativa || '')}</small>` : '';
    return `<tr data-pedido="${f.id}"><td>${esc(e.nome)}</td><td>${fmt(f.inicio)}</td><td>${fmt(fim(f))}</td>
      <td>${f.dias}${f.abono ? ' + 10 (abono)' : ''}${reduzido}</td><td><span class="tag s-${cls}">${label}</span></td>
      <td>${esc(f.justificativa || '—')}</td><td>${acoes}</td></tr>`;
  }).join('') || `<tr><td class="empty" colspan="7">Nenhuma solicitação.</td></tr>`;
}

// Aba Vínculos (DP/Master): todos os funcionários do RH; os sem gerente aparecem primeiro.
function renderVinculos() {
  $('#vinBody').innerHTML = [...state.db].sort((a, b) => !!a.id - !!b.id || a.nome.localeCompare(b.nome)).map(e =>
    `<tr class="${e.id ? '' : 'warn'}"><td>${esc(e.codigo)}</td><td>${esc(e.nome)}<small>${esc(e.cargo)}</small></td><td>${esc(e.setor)}</td>
     <td>${e.id ? respHtml(e.gerente_id) : '<span class="tag warn">Sem vínculo</span>'}</td>
     <td>${e.id ? fmt(e.admissao) : '—'}</td><td>${e.id ? fmt(e.limite2) : '—'}</td>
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

// Pedido: aprovar/recusar/reduzir (RH, DP, Master), confirmar baixa (DP), excluir (Master). A regra roda no banco.
async function acao(a, p) {
  if (a === 'red') return abrirReducao(+p);
  let j = null;
  if (a === 'no') {
    j = (prompt('Justificativa da recusa (obrigatória):') || '').trim();
    if (!j) return;
  }
  if (a === 'del' && !confirm('Excluir este pedido?')) return;
  run(sb.rpc('ferias_mudar_pedido', { p: +p, acao: a, j }));
}

// Funcionário: vincular/editar vínculo (DP/Master), ajustar saldo (DP/Master) e remover vínculo (Master).
// Preenche o formulário de vínculo com o funcionário escolhido (botão da tabela ou autocomplete).
function preencherVinculo(e) {
  const f = $('#empForm').elements;
  f.unidade.value = e.setor; f.codigo.value = e.codigo;
  renderGerentes(e.gerente_id || ''); // só responsáveis que atendem a unidade deste funcionário
  ['gerente_id', 'admissao', 'limite2'].forEach(n => f[n].value = e[n] || '');
  f.saldo.value = e.saldo ?? 30;
  $('#vinNome').value = `${e.nome} — cód. ${e.codigo} · ${e.setor}`;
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
  const linhas = [['Código', 'Nome', 'Cargo', 'Setor', 'Gerente', 'Status', 'Limite 2º período', 'Saldo (dias)']]
    .concat(filtered().map(e => [e.codigo, e.nome, e.cargo, e.setor, mgr(e.gerente_id), statusOf(e), fmt(limiteExibido(e)), e.saldo]));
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
    const f = { vinculo_id: e.id, inicio: fd.get('inicio'), dias: +fd.get('dias'), abono: fd.has('abono') };
    if (regraGerente()) {
      const min = inicioMinimoGerente();
      if (!f.inicio || f.inicio < min)
        return alert(`Data não permitida.\n\nHoje é ${fmt(hoje())}: o gerente só pode solicitar férias a partir de ${fmt(min)}.\n\n`
          + 'Regra: até o dia 15 libera o mês seguinte; a partir do dia 16, somente do 2º mês seguinte em diante.');
    }
    if (f.inicio < hoje()) return alert('A data de início não pode estar no passado.');
    if (custo(f) > disponivel(e)) return alert(`Saldo livre insuficiente (${disponivel(e)} dias).`);
    if (await run(sb.from('ferias_pedidos').insert(f))) ev.target.reset();
  };

  // Lançamento direto de férias já realizadas (DP/Master): sem aprovação, aceita datas passadas
  $('#lancForm').onsubmit = async ev => {
    ev.preventDefault();
    const fd = new FormData(ev.target);
    if (await run(sb.rpc('ferias_lancar', { p_vinculo: +fd.get('emp'), p_inicio: fd.get('inicio'), p_dias: +fd.get('dias'),
        p_abono: fd.has('abono'), p_descontar: fd.has('descontar') }))) ev.target.reset();
  };

  // Vínculo funcionário ↔ gerente (DP e Master); o funcionário vem do banco de RH
  bindAutocomplete();
  $('#empForm').onreset = () => { ['unidade', 'codigo'].forEach(n => $('#empForm').elements[n].value = ''); $('#vinNome').value = ''; acFechar(); renderGerentes(); };
  $('#empForm').onsubmit = async ev => {
    ev.preventDefault();
    const d = Object.fromEntries(new FormData(ev.target));
    if (!d.codigo) return alert('Escolha um funcionário: busque pelo nome/código e selecione na lista, ou use o botão "Vincular" da tabela.');
    if (state.uuOk && !unidadesDe(d.gerente_id).includes(d.unidade))
      return alert(`Este gerente não atende a unidade ${d.unidade}.\n\nPeça ao Master para ligar a unidade ao gerente em "Usuários do Sistema".`);
    d.saldo = +d.saldo;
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

/* ---------- 9. Início: sempre abre na tela de login ---------- */
(async () => {
  bind(); preencherLogin(); applyLogo();
  window.lucide && lucide.createIcons();
})();
