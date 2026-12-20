#!/usr/bin/env bash
# Installe (ou met à jour) le service de transfert sur le serveur nginx d'attenna.net.
# Usage, en root, depuis ce dossier :  ./install.sh
# Ensuite, une seule fois : ajouter dans le bloc server d'attenna.net
#   include /etc/nginx/snippets/attenna-transfert.conf;
# et, sur le reverse proxy YunoHost, la règle de yunohost-pathfile.conf.
# Filtre France : sans DNS sur le serveur, déposer la liste RIPE dans
#   /var/cache/attenna-transfert/geo.json (le service la crée seul s'il a Internet).
set -euo pipefail
cd "$(dirname "$0")"

install -d -m 755 /opt/attenna-transfert
install -m 644 transfert.py /opt/attenna-transfert/transfert.py
install -m 644 attenna-transfert.service /etc/systemd/system/attenna-transfert.service
install -d /etc/nginx/snippets
install -m 644 nginx-transfert.conf /etc/nginx/snippets/attenna-transfert.conf

systemctl daemon-reload
systemctl enable --now attenna-transfert
systemctl restart attenna-transfert
nginx -t && systemctl reload nginx
echo "OK : $(curl -fsS http://127.0.0.1:8765/health)"
