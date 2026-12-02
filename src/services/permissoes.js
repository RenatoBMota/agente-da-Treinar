'use strict';
const { all, get, run, tx } = require('../db');

/**
 * Catálogo de permissões. Cada perfil pertence a uma área ('rh' ou 'comprador') e só pode
 * receber permissões dessa área. O perfil de sistema "RH – Administrador" tem sempre todas as
 * permissões do RH e não pode ser editado, para que o sistema nunca fique sem administrador.
 */
const CATALOGO = [
  { area: 'rh', grupo: 'Painel e agenda', itens: [
    ['rh.dashboard', 'Ver dashboard'],
    ['rh.calendario', 'Ver calendário e janelas'],
    ['rh.disponibilidade', 'Cadastrar, editar e excluir disponibilidade'],
    ['rh.bloqueios', 'Bloquear e desbloquear janelas'],
  ] },
  { area: 'rh', grupo: 'Agendamentos', itens: [
    ['rh.agendamentos.ver', 'Ver agendamentos e comprovantes'],
    ['rh.agendar', 'Criar agendamentos (próprios ou em nome de um comprador)'],
    ['rh.agendamentos.gerenciar', 'Confirmar, cancelar, reagendar e reemitir comprovante'],
    ['rh.realizacao', 'Registrar realização dos treinamentos'],
  ] },
  { area: 'rh', grupo: 'Fornecedores', itens: [
    ['rh.fornecedores.ver', 'Ver fornecedores'],
    ['rh.fornecedores.editar', 'Cadastrar e editar fornecedores'],
    ['rh.penalidades', 'Aplicar, analisar e remover penalidades'],
  ] },
  { area: 'rh', grupo: 'Acessos', itens: [
    ['rh.solicitacoes', 'Aprovar e recusar solicitações de acesso'],
    ['rh.usuarios', 'Gerenciar usuários (criar, bloquear, redefinir senha)'],
    ['rh.permissoes', 'Gerenciar perfis e permissões'],
  ] },
  { area: 'rh', grupo: 'Gestão', itens: [
    ['rh.relatorios', 'Relatórios e exportação'],
    ['rh.configuracoes', 'Configurações do sistema'],
    ['rh.auditoria', 'Histórico de auditoria'],
  ] },
  { area: 'comprador', grupo: 'Comprador', itens: [
    ['app.agendar', 'Criar agendamentos'],
    ['app.cancelar', 'Cancelar e reagendar os próprios agendamentos'],
    ['app.fornecedores', 'Cadastrar e editar fornecedores'],
  ] },
];

const ROTULOS = Object.fromEntries(CATALOGO.flatMap((g) => g.itens));
const AREA_DA_CHAVE = Object.fromEntries(CATALOGO.flatMap((g) => g.itens.map(([k]) => [k, g.area])));
const chavesDaArea = (area) => CATALOGO.filter((g) => g.area === area).flatMap((g) => g.itens.map(([k]) => k));
const AREAS = { rh: 'RH (administração)', comprador: 'Comprador' };

/**
 * Menu lateral em grupos. Cada grupo vira um item do menu; quando tem mais de uma aba
 * visível, as abas aparecem no topo da página. Aba: [link, rótulo, permissão (null = livre)].
 * `extras`: outros caminhos que também pertencem ao grupo (ex.: detalhe de uma janela).
 */
const MENU = {
  rh: [
    { rotulo: 'Dashboard', icone: 'grid', abas: [['/rh', 'Dashboard', 'rh.dashboard']] },
    { rotulo: 'Janelas', icone: 'cal', extras: ['/rh/janelas'], abas: [
      ['/rh/calendario', 'Calendário', 'rh.calendario'],
      ['/rh/disponibilidade', 'Disponibilidade', 'rh.disponibilidade'],
      ['/rh/bloqueios', 'Bloqueios', 'rh.bloqueios'],
    ] },
    { rotulo: 'Agendamentos', icone: 'list', abas: [
      ['/rh/agendamentos', 'Agendamentos', 'rh.agendamentos.ver'],
      ['/rh/agendar?novo=1', 'Novo agendamento', 'rh.agendar'],
      ['/rh/realizacao', 'Controle de realização', 'rh.realizacao'],
    ] },
    { rotulo: 'Fornecedores', icone: 'box', abas: [
      ['/rh/fornecedores', 'Cadastro', 'rh.fornecedores.ver'],
      ['/rh/penalidades', 'Penalidades', 'rh.penalidades'],
    ] },
    { rotulo: 'Relatórios', icone: 'chart', abas: [['/rh/relatorios', 'Relatórios', 'rh.relatorios']] },
    { rotulo: 'Configurações', icone: 'gear', abas: [
      ['/rh/configuracoes', 'Parâmetros', 'rh.configuracoes'],
      ['/rh/configuracoes/informativo', 'Informativo', 'rh.configuracoes'],
      ['/rh/configuracoes/filiais', 'Filiais', 'rh.configuracoes'],
      ['/rh/configuracoes/feriados', 'Feriados', 'rh.configuracoes'],
      ['/rh/configuracoes/emails', 'E-mails enviados', 'rh.configuracoes'],
      ['/rh/usuarios', 'Usuários', 'rh.usuarios'],
      ['/rh/solicitacoes', 'Solicitações de acesso', 'rh.solicitacoes'],
      ['/rh/perfis', 'Perfis e permissões', 'rh.permissoes'],
      ['/rh/auditoria', 'Auditoria', 'rh.auditoria'],
    ] },
  ],
  comprador: [
    { rotulo: 'Início', icone: 'grid', abas: [['/app', 'Início', null]] },
    { rotulo: 'Agendamentos', icone: 'list', abas: [
      ['/app/agendamentos', 'Meus agendamentos', null],
      ['/app/agendar?novo=1', 'Novo agendamento', 'app.agendar'],
      ['/app/calendario', 'Calendário', null],
    ] },
    { rotulo: 'Fornecedores', icone: 'box', abas: [['/app/fornecedores', 'Fornecedores', null]] },
    { rotulo: 'Meus dados', icone: 'user', abas: [['/app/meus-dados', 'Meus dados', null]] },
  ],
};

/** Quanto do caminho atual um link cobre (0 = não cobre). Usa o prefixo mais longo. */
function cobertura(href, caminho) {
  const h = href.split('?')[0];
  if (h === '/rh' || h === '/app') return caminho === h || caminho === `${h}/` ? h.length : 0;
  return caminho === h || caminho.startsWith(`${h}/`) ? h.length : 0;
}

/** Menu do usuário: grupos visíveis e as abas do grupo da página atual. */
function montarMenu(u, permissoes, caminho) {
  const grupos = MENU[u.perfil].map((g) => {
    const abas = g.abas.filter((a) => !a[2] || permissoes.has(a[2])).map(([href, rotulo]) => ({ href, rotulo, cob: cobertura(href, caminho) }));
    const cobExtra = Math.max(0, ...(g.extras || []).map((e) => cobertura(e, caminho)));
    return { rotulo: g.rotulo, icone: g.icone, abas, href: abas[0] && abas[0].href, cob: Math.max(cobExtra, ...abas.map((a) => a.cob), 0) };
  }).filter((g) => g.abas.length);
  const melhor = Math.max(0, ...grupos.map((g) => g.cob));
  const atual = melhor ? grupos.find((g) => g.cob === melhor) : null;
  if (atual) {
    atual.ativo = true;
    const m = Math.max(0, ...atual.abas.map((a) => a.cob));
    for (const a of atual.abas) a.ativa = m > 0 && a.cob === m;
  }
  return { grupos, abas: atual && atual.abas.length > 1 ? atual.abas : null };
}

// ---------- Perfis ----------
const perfilBase = (area) => get('SELECT * FROM perfis WHERE sistema = ?', area === 'rh' ? 'admin' : 'comprador');
const perfilPorId = (id) => get('SELECT * FROM perfis WHERE id = ?', id);

function garantirPerfisBase() {
  if (!perfilBase('rh')) {
    run("INSERT INTO perfis (nome, descricao, area, sistema) VALUES ('RH – Administrador', 'Acesso total à área do RH. Perfil do sistema, não editável.', 'rh', 'admin')");
  }
  if (!perfilBase('comprador')) {
    const id = Number(run("INSERT INTO perfis (nome, descricao, area, sistema) VALUES ('Comprador', 'Perfil padrão dos compradores aprovados.', 'comprador', 'comprador')").lastInsertRowid);
    for (const k of chavesDaArea('comprador')) run('INSERT INTO perfil_permissoes (perfil_id, permissao) VALUES (?, ?)', id, k);
  }
  run('UPDATE usuarios SET perfil_id = ? WHERE perfil_id IS NULL AND perfil = ?', perfilBase('rh').id, 'rh');
  run('UPDATE usuarios SET perfil_id = ? WHERE perfil_id IS NULL AND perfil = ?', perfilBase('comprador').id, 'comprador');
}

/** Perfil do usuário (cai no perfil base da área se não houver um válido). */
function perfilDoUsuario(u) {
  const p = u.perfil_id ? perfilPorId(u.perfil_id) : null;
  return p && p.area === u.perfil ? p : perfilBase(u.perfil);
}

function permissoesDoPerfil(perfil) {
  if (perfil.sistema === 'admin') return new Set(chavesDaArea('rh'));
  return new Set(all('SELECT permissao FROM perfil_permissoes WHERE perfil_id = ?', perfil.id).map((r) => r.permissao));
}

const excecoesDoUsuario = (uid) => all('SELECT permissao, concedida FROM usuario_permissoes WHERE usuario_id = ?', uid);

/** Permissões efetivas: as do perfil, mais as concedidas e menos as retiradas individualmente. */
function efetivas(u) {
  const perfil = perfilDoUsuario(u);
  const set = permissoesDoPerfil(perfil);
  for (const e of excecoesDoUsuario(u.id)) {
    if (AREA_DA_CHAVE[e.permissao] !== perfil.area) continue;
    if (e.concedida) set.add(e.permissao); else set.delete(e.permissao);
  }
  return set;
}

/** Quantos usuários ativos ainda conseguem administrar permissões. */
function gestoresAtivos() {
  return all("SELECT * FROM usuarios WHERE status = 'aprovado' AND perfil = 'rh'").filter((u) => efetivas(u).has('rh.permissoes')).length;
}

class PermissaoError extends Error {}

/** Executa fn em transação e desfaz tudo se o sistema ficar sem quem administre permissões. */
function protegido(fn) {
  return tx(() => {
    const r = fn();
    if (gestoresAtivos() === 0) {
      throw new PermissaoError('A alteração foi desfeita: o sistema ficaria sem nenhum usuário ativo com a permissão "Gerenciar perfis e permissões".');
    }
    return r;
  });
}

function listarPerfis() {
  return all(`SELECT p.*, (SELECT COUNT(*) FROM usuarios u WHERE u.perfil_id = p.id) AS usuarios
                FROM perfis p ORDER BY p.area DESC, p.sistema IS NULL, p.nome`).map((p) => ({ ...p, permissoes: permissoesDoPerfil(p) }));
}

/** Primeira página que o usuário pode abrir (usada quando ele não tem acesso ao dashboard). */
function primeiraPagina(u, permissoes) {
  const aba = MENU[u.perfil].flatMap((g) => g.abas).find((a) => !a[2] || permissoes.has(a[2]));
  return aba ? aba[0] : null;
}

garantirPerfisBase();

module.exports = {
  CATALOGO, ROTULOS, AREAS, MENU, montarMenu, AREA_DA_CHAVE, chavesDaArea, perfilBase, perfilPorId, perfilDoUsuario,
  permissoesDoPerfil, excecoesDoUsuario, efetivas, gestoresAtivos, protegido, PermissaoError, listarPerfis,
  primeiraPagina, garantirPerfisBase,
};
