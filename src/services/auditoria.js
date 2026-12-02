'use strict';
const { run } = require('../db');

/** Registra uma operação na trilha de auditoria. */
function audit(req, acao, entidade, entidadeId, detalhes) {
  const usuarioId = req && req.user ? req.user.id : null;
  const ip = req ? (req.ip || null) : null;
  run(
    'INSERT INTO auditoria (usuario_id, acao, entidade, entidade_id, detalhes, ip) VALUES (?, ?, ?, ?, ?, ?)',
    usuarioId, acao, entidade || null, entidadeId ?? null, detalhes ? JSON.stringify(detalhes) : null, ip,
  );
}

const ACOES = {
  login: 'Login',
  logout: 'Logout',
  login_falha: 'Falha de login',
  cadastro_solicitado: 'Solicitação de cadastro',
  usuario_aprovado: 'Usuário aprovado',
  usuario_recusado: 'Usuário recusado',
  usuario_bloqueado: 'Usuário bloqueado',
  usuario_reativado: 'Usuário reativado',
  usuario_perfil: 'Perfil alterado',
  usuario_criado: 'Usuário criado pelo RH',
  senha_alterada: 'Senha alterada',
  senha_recuperacao: 'Recuperação de senha solicitada',
  senha_redefinida: 'Senha redefinida por link',
  dados_atualizados: 'Dados pessoais atualizados',
  janela_criada: 'Janelas criadas',
  janela_editada: 'Janela editada',
  janela_excluida: 'Janela excluída',
  janela_bloqueada: 'Janela bloqueada',
  janela_desbloqueada: 'Janela desbloqueada',
  fornecedor_criado: 'Fornecedor cadastrado',
  fornecedor_editado: 'Fornecedor editado',
  agendamento_criado: 'Agendamento criado',
  agendamento_cancelado: 'Agendamento cancelado',
  agendamento_reagendado: 'Agendamento reagendado',
  agendamento_status: 'Status do agendamento alterado',
  realizacao_registrada: 'Realização registrada',
  comprovante_emitido: 'Comprovante emitido',
  comprovante_reemitido: 'Comprovante reemitido',
  penalidade_aplicada: 'Penalidade aplicada',
  penalidade_removida: 'Penalidade removida',
  penalidade_encerrada: 'Penalidade encerrada automaticamente',
  parametros_alterados: 'Parâmetros alterados',
  informativo_alterado: 'Informativo alterado',
  feriado_criado: 'Feriado cadastrado',
  feriado_excluido: 'Feriado excluído',
  relatorio_exportado: 'Relatório exportado',
  senha_redefinida_rh: 'Senha redefinida pelo RH',
  filial_criada: 'Filial cadastrada',
  filial_editada: 'Filial alterada',
  filial_excluida: 'Filial excluída',
  usuario_filiais: 'Filiais de acesso alteradas',
  permissoes_usuario: 'Permissões do usuário alteradas',
  permissoes_perfil: 'Permissões de perfil alteradas',
  perfil_criado: 'Perfil criado',
  perfil_editado: 'Perfil editado',
  perfil_excluido: 'Perfil excluído',
};

module.exports = { audit, ACOES };
