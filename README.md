# Training Hub

Sistema web de **gestão e agendamento de treinamentos de fornecedores**. O RH administra a agenda e os compradores agendam de forma autônoma. Cada reserva gera automaticamente um comprovante em PDF com as orientações obrigatórias ao fornecedor.

## Como rodar

Requer **Node.js 22.5 ou superior**. O banco é SQLite nativo do Node, então não há banco externo para instalar.

```bash
npm install
npm run seed:demo   # opcional: cria dados de demonstração
npm start           # http://localhost:3000
```

| Usuário (demo) | Perfil | Senha |
|---|---|---|
| rh@empresa.com.br | RH | Demo1234 |
| compras@empresa.com.br | Comprador | Demo1234 |
| bruno.lima@empresa.com.br | Comprador | Demo1234 |

Sem o `seed:demo`, o primeiro start cria apenas o usuário RH `rh@empresa.com.br` com a senha temporária padrão `12345678`, e a troca de senha é obrigatória no primeiro acesso. Para outro e-mail e senha, use `ADMIN_EMAIL` e `ADMIN_PASSWORD`.

Testes das regras de negócio: `npm test`

## Instalação em VPS (Hostinger com n8n / Docker + Traefik)

O sistema roda em um contêiner próprio, atrás do mesmo Traefik que já publica o n8n. Ele **não mexe** no n8n.

1. No DNS do domínio, crie um registro **A**, por exemplo `treinamentos.suaempresa.com.br`, apontando para o IP da VPS.
2. Acesse a VPS como root (SSH ou "Console web" do hPanel) e rode:
   ```bash
   curl -fsSL https://raw.githubusercontent.com/RenatoBMota/agente-da-treinar/main/deploy/instalar.sh -o instalar.sh
   bash instalar.sh treinamentos.suaempresa.com.br
   ```
   O script detecta o Traefik, baixa o código em `/opt/training-hub`, gera o `.env` (com `SESSION_SECRET` aleatório), sobe o contêiner e confere se ele está saudável.
3. Acesse `https://treinamentos.suaempresa.com.br` com o e-mail do RH informado e a senha temporária `12345678`.

- **Atualizar:** `bash /opt/training-hub/deploy/instalar.sh`
- **Backup do banco:** `bash /opt/training-hub/deploy/backup.sh` (mantém os 30 últimos em `/opt/training-hub-backups`)
- **E-mail real:** descomente as linhas `SMTP_*` em `/opt/training-hub/.env` e rode o instalar de novo
- **Logs:** `docker logs -f training-hub`

Os dados ficam no volume Docker `training-hub-data` e sobrevivem a atualizações.

## Variáveis de ambiente

Copie `.env.example` para `.env` (carregado automaticamente pelo `npm start`) ou defina as variáveis no servidor.

| Variável | Uso |
|---|---|
| `PORT` | Porta HTTP (padrão 3000) |
| `BASE_URL` | URL pública, usada nos links dos e-mails e no QR Code |
| `DB_PATH` | Caminho do banco SQLite (padrão `data/traininghub.db`) |
| `SESSION_SECRET` | Segredo da sessão. Se ausente, é gerado e guardado no banco |
| `COOKIE_SECURE=1` | Cookie só via HTTPS (use em produção) |
| `TRUST_PROXY=1` | Quando estiver atrás de proxy reverso |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_SECURE`, `SMTP_FROM` | Envio real de e-mails |
| `TZ` | Fuso horário (padrão `America/Sao_Paulo`) |

Sem SMTP configurado, os e-mails ficam registrados como "simulado" em **Configurações → E-mails enviados**, com o anexo PDF, o que facilita a homologação.

## O que está implementado

**Acesso**
- Login com e-mail corporativo.
- Cadastro autônomo, aprovado ou recusado pelo RH (com justificativa) e consulta de status da solicitação.
- Senha temporária com troca obrigatória no primeiro acesso.
- Recuperação de senha por link individual, com validade e uso único. Se o e-mail não chegar, o RH pode redefinir a senha na tela do usuário.
- Bloqueio e reativação de usuários.
- Limite de tentativas de login, proteção CSRF e senhas com bcrypt.

**RH** (menu agrupado em Dashboard, Janelas, Agendamentos, Fornecedores, Relatórios e Configurações, com abas dentro de cada grupo)
- Dashboard com os indicadores da especificação.
- Calendário mensal colorido por status (com texto e legenda, para acessibilidade).
- Disponibilidade única ou recorrente, com **prévia** que respeita feriados, conflitos e datas passadas. A configuração inicial vem dos parâmetros: 2 turmas, 15h30–16h30 e 16h40–17h40, 15 participantes.
- Bloqueio e desbloqueio de janelas com motivo. Se a janela tiver reserva, o RH precisa decidir explicitamente, e comprador e fornecedor são notificados.
- Agendamentos: criar (próprio ou em nome de um comprador), confirmar, cancelar com justificativa, reagendar e reemitir comprovante.
- Cadastro de fornecedores também pelo RH.
- Controle de realização, com participantes por turma, treinador e observações.
- Fornecedores com histórico de alterações.
- Penalidades: automáticas, manuais e remoção com justificativa.
- Usuários e solicitações de acesso, com redefinição de senha pelo RH.
- **Perfis e permissões:** perfis personalizados (ex.: "RH – Consulta") com matriz de permissões por função e exceções individuais por usuário (conceder ou retirar). O perfil "RH – Administrador" é fixo e o sistema impede que fique sem ninguém capaz de gerenciar permissões.
- **Multifilial:** cadastro de filiais (nome, cidade, endereço) em Configurações → Filiais. Cada janela pertence a uma filial. Uma mesma disponibilidade pode ser criada em várias filiais de uma vez, e o mesmo horário em filiais diferentes não conflita. Com mais de uma filial, o calendário mostra "horário + nome fantasia do fornecedor" e a filial logo abaixo, e há um filtro por filial no calendário, nas listas, no dashboard e nos relatórios. Na tela do usuário, o RH define a quais filiais cada pessoa tem acesso (sem marcação = todas). Isso vale tanto para RH quanto para comprador, inclusive para os e-mails ao RH.
- Relatórios com filtros, indicadores gerenciais (com gráfico por filial) e exportação CSV (abre direto no Excel).
- Configurações: parâmetros, informativo versionado, filiais, feriados e e-mails.
- Histórico de auditoria.

**Comprador**
- Painel inicial.
- Calendário: blocos de horário do RH não aparecem para o comprador, e reservas de outros compradores aparecem só como "Ocupado".
- Assistente de agendamento em 4 etapas. Na etapa de dados, o comprador escolhe quantas turmas vai usar (1 ou 2, até o total da janela). O comprovante, os lembretes, a realização e os relatórios consideram só as turmas escolhidas.
- **Regra: 1 fornecedor por dia em cada filial.** Depois que um fornecedor agenda, as outras janelas do mesmo dia naquela filial ficam indisponíveis (no calendário do RH aparecem como "Indisponível"). Outras filiais não são afetadas. O próprio agendamento pode ser reagendado para outro horário do mesmo dia.
- Cadastro de fornecedor centralizado: validação de CNPJ e bloqueio de duplicidade.
- Meus agendamentos, download e impressão do comprovante, reenvio por e-mail.
- Cancelamento e reagendamento.
- Meus dados.

**Comprovante PDF**
- Protocolo, status, QR Code de consulta pública (sem dados pessoais) e histórico de versões com identificação das alterações.
- O comprovante mostra o local (filial e endereço). O informativo usa marcadores (`{LISTA_TURMAS}`, `{QTD_TURMAS}`, `{FILIAL}`, `{ENDERECO_FILIAL}`…). Assim, o documento sempre mostra os horários realmente cadastrados para aquele treinamento.

**Automático** (rotina a cada 10 min)
- Lembretes configuráveis (padrão 7d, 3d, 48h e 24h).
- Liberação de penalidades vencidas.
- Limpeza de sessões.

## Decisões sobre pontos em aberto da especificação

Todos esses pontos são parametrizáveis em **Configurações**.

1. **Uma reserva por janela.** A janela é o bloco do dia com suas turmas (ex.: 15h30 e 16h40), e um fornecedor reserva o bloco inteiro. A unicidade é garantida por um índice único no banco, então duas reservas simultâneas não passam.
2. **Cancelamento entre 48h e o dia do evento.** É permitido e marcado como "fora do prazo". O RH analisa e decide se aplica penalidade (padrão), ou a penalidade pode ser automática. No dia do evento, a penalidade de 3 meses é sempre automática e fica vinculada ao **CNPJ**, então outro comprador não consegue contorná-la.
3. **Reagendamento.** Exige a mesma antecedência mínima (48h) e gera novo protocolo e novo comprovante. O agendamento original fica com status "Reagendado".
4. **Senha temporária.** O padrão segue a especificação (`12345678`, armazenada com hash e de troca obrigatória). A recomendação técnica do documento também está disponível: o modo "senha individual aleatória", enviada por e-mail.
5. **Feriados.** Ganharam cadastro próprio, usado no cadastro recorrente.

## Estrutura

```
src/
  server.js, app.js, middleware.js, db.js (esquema SQLite), util.js, seed.js
  routes/    auth.js · comprador.js · rh.js · compartilhado.js
  services/  agenda · agendamentos · penalidades · comprovante (PDF) · notificacoes · email
             tarefas (lembretes) · indicadores · fornecedores · config · auditoria
views/       EJS (renderização no servidor, funciona sem JavaScript)
public/      CSS responsivo e JS mínimo
test/        testes das regras de negócio (node:test)
```
