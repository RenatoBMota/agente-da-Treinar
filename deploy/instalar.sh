#!/usr/bin/env bash
# Instala ou atualiza o Training Hub em uma VPS com Docker + Traefik (ex.: VPS Hostinger com n8n).
# Uso (como root):  bash instalar.sh treinamentos.suaempresa.com.br
set -euo pipefail

REPO="https://github.com/RenatoBMota/agente-da-treinar.git"
DIR="/opt/training-hub"

vermelho() { printf '\033[31m%s\033[0m\n' "$*"; }
verde() { printf '\033[32m%s\033[0m\n' "$*"; }
amarelo() { printf '\033[33m%s\033[0m\n' "$*"; }
passo() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }

[ "$(id -u)" -eq 0 ] || { vermelho "Execute como root."; exit 1; }
command -v docker >/dev/null || { vermelho "Docker não encontrado."; exit 1; }
docker compose version >/dev/null 2>&1 || { vermelho "Docker Compose (plugin) não encontrado."; exit 1; }
command -v git >/dev/null || { apt-get update -qq && apt-get install -y -qq git; }

# ---------- Domínio ----------
DOMINIO="${1:-}"
if [ -z "$DOMINIO" ] && [ -f "$DIR/.env" ]; then DOMINIO="$(grep -E '^TH_DOMAIN=' "$DIR/.env" | cut -d= -f2-)"; fi
if [ -z "$DOMINIO" ]; then read -rp "Domínio do sistema (ex.: treinamentos.suaempresa.com.br): " DOMINIO; fi
DOMINIO="$(echo "$DOMINIO" | tr 'A-Z' 'a-z' | sed -E 's#^https?://##; s#/.*$##')"
[ -n "$DOMINIO" ] || { vermelho "Domínio obrigatório."; exit 1; }

passo "Conferindo o DNS de $DOMINIO"
IP_SERVIDOR="$(curl -4 -s --max-time 5 https://ifconfig.me || hostname -I | awk '{print $1}')"
IP_DNS="$(getent ahostsv4 "$DOMINIO" | awk 'NR==1{print $1}' || true)"
if [ "$IP_DNS" = "$IP_SERVIDOR" ]; then
  verde "DNS ok: $DOMINIO -> $IP_DNS"
else
  amarelo "Atenção: $DOMINIO aponta para '${IP_DNS:-nada}', mas este servidor é $IP_SERVIDOR."
  amarelo "Crie um registro A '$DOMINIO' -> $IP_SERVIDOR. Sem isso o certificado HTTPS não será emitido."
  read -rp "Continuar mesmo assim? [s/N] " r; [[ "$r" =~ ^[sS]$ ]] || exit 1
fi

# ---------- Traefik existente ----------
passo "Procurando o Traefik (proxy usado pelo n8n)"
TRAEFIK_ID="$(docker ps --format '{{.ID}} {{.Image}}' | awk 'tolower($2) ~ /traefik/ {print $1; exit}')"
if [ -z "$TRAEFIK_ID" ]; then
  vermelho "Nenhum contêiner Traefik em execução foi encontrado."
  vermelho "Envie a saída de 'docker ps' para ajustarmos a instalação."
  exit 1
fi
TRAEFIK_NETWORK="$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$TRAEFIK_ID" | awk '{print $1}')"
ARGS="$(docker inspect -f '{{join .Config.Cmd " "}} {{join .Args " "}}' "$TRAEFIK_ID")"
TRAEFIK_CERTRESOLVER="$(echo "$ARGS" | grep -oE 'certificatesresolvers\.[A-Za-z0-9_-]+' | head -1 | cut -d. -f2 || true)"
TRAEFIK_ENTRYPOINT="$(echo "$ARGS" | grep -oE 'entrypoints\.[A-Za-z0-9_-]+\.address=:443' | head -1 | cut -d. -f2 || true)"
TRAEFIK_CERTRESOLVER="${TRAEFIK_CERTRESOLVER:-mytlschallenge}"
TRAEFIK_ENTRYPOINT="${TRAEFIK_ENTRYPOINT:-websecure}"
verde "Traefik: rede '$TRAEFIK_NETWORK', entrada '$TRAEFIK_ENTRYPOINT', certificados '$TRAEFIK_CERTRESOLVER'"

# ---------- Código ----------
passo "Baixando o código em $DIR"
if [ -d "$DIR/.git" ]; then
  git -C "$DIR" pull --ff-only
else
  git clone --depth 1 "$REPO" "$DIR"
fi
cd "$DIR"

# ---------- Configuração (.env) ----------
definir() { # definir CHAVE VALOR  -> cria ou substitui a linha no .env
  if grep -qE "^$1=" .env; then sed -i "s#^$1=.*#$1=$2#" .env; else echo "$1=$2" >> .env; fi
}
if [ ! -f .env ]; then
  passo "Criando .env"
  read -rp "E-mail do primeiro usuário RH [rh@${DOMINIO#*.}]: " ADMIN_EMAIL
  ADMIN_EMAIL="${ADMIN_EMAIL:-rh@${DOMINIO#*.}}"
  cat > .env <<ENV
# Training Hub – configuração do servidor
PORT=3000
SESSION_SECRET=$(openssl rand -hex 32)
ADMIN_EMAIL=$ADMIN_EMAIL
# E-mail real (opcional). Sem isso, os e-mails ficam só registrados no sistema.
# SMTP_HOST=smtp.hostinger.com
# SMTP_PORT=465
# SMTP_SECURE=1
# SMTP_USER=nao-responda@seudominio.com.br
# SMTP_PASS=
# SMTP_FROM=Training Hub <nao-responda@seudominio.com.br>
ENV
  chmod 600 .env
fi
definir TH_DOMAIN "$DOMINIO"
definir BASE_URL "https://$DOMINIO"
definir TRAEFIK_NETWORK "$TRAEFIK_NETWORK"
definir TRAEFIK_ENTRYPOINT "$TRAEFIK_ENTRYPOINT"
definir TRAEFIK_CERTRESOLVER "$TRAEFIK_CERTRESOLVER"

# ---------- Subir ----------
passo "Construindo e iniciando o contêiner"
docker compose up -d --build

passo "Aguardando o sistema responder"
for i in $(seq 1 30); do
  ST="$(docker inspect -f '{{.State.Health.Status}}' training-hub 2>/dev/null || echo starting)"
  [ "$ST" = "healthy" ] && break
  sleep 2
done
if [ "$ST" != "healthy" ]; then
  vermelho "O contêiner não ficou saudável. Últimas linhas do log:"
  docker logs --tail 40 training-hub
  exit 1
fi
docker image prune -f >/dev/null 2>&1 || true

verde "
Training Hub no ar: https://$DOMINIO
(o certificado HTTPS pode levar 1 a 2 minutos na primeira vez)
"
PENDENTE="$(docker exec training-hub node --disable-warning=ExperimentalWarning -e "const d=new (require('node:sqlite').DatabaseSync)('/app/data/traininghub.db');console.log(d.prepare(\"SELECT COUNT(*) n FROM usuarios WHERE perfil='rh' AND senha_temporaria=0\").get().n)" 2>/dev/null || echo 1)"
if [ "$PENDENTE" = "0" ]; then
  echo "Primeiro acesso: $(grep -E '^ADMIN_EMAIL=' .env | cut -d= -f2-)  /  senha temporária 12345678 (troca obrigatória)"
fi
echo "Atualizar depois: bash $DIR/deploy/instalar.sh   |   Backup: bash $DIR/deploy/backup.sh"
