#!/usr/bin/env bash
# Bot-Binance one-shot VPS bootstrap.
# Run as a non-root user with sudo privileges, AFTER cloning the repo.
# Usage:  bash scripts/vps-bootstrap.sh

set -euo pipefail

echo "▶ Updating system..."
sudo apt update && sudo apt upgrade -y

echo "▶ Installing chrony (clock sync), fail2ban, ufw, curl..."
sudo apt install -y chrony fail2ban ufw curl
sudo systemctl enable --now chronyd fail2ban

echo "▶ Configuring firewall (only SSH inbound)..."
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow 22/tcp
sudo ufw --force enable

if ! command -v node >/dev/null 2>&1; then
  echo "▶ Installing Node 20..."
  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
  sudo apt install -y nodejs
fi

if ! command -v pm2 >/dev/null 2>&1; then
  echo "▶ Installing PM2 globally..."
  sudo npm install -g pm2
fi

echo "▶ Installing project dependencies..."
npm ci

echo "▶ Building..."
npm run build

echo "▶ Setting up log rotation..."
pm2 install pm2-logrotate || true
pm2 set pm2-logrotate:max_size 10M
pm2 set pm2-logrotate:retain 14
pm2 set pm2-logrotate:compress true

mkdir -p logs

if [ ! -f .env ]; then
  echo "❌ .env file is MISSING. Create it (chmod 600) before starting:"
  echo "   cp .env.example .env && nano .env && chmod 600 .env"
  exit 1
fi

echo "▶ Starting bot under PM2..."
pm2 start ecosystem.config.js
pm2 save

echo ""
echo "✅ Done."
echo "▶ Run the following to enable auto-start on reboot:"
echo "    pm2 startup"
echo "  (then copy & run the command PM2 prints)"
echo ""
echo "Useful commands:"
echo "  pm2 status"
echo "  pm2 logs bot-binance"
echo "  pm2 monit"
