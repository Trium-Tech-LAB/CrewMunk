#!/bin/zsh
cd -- "$(dirname -- "$0")" || exit 1
printf '\nCrewmunk — prototype Iris\nOuvrez http://127.0.0.1:8789/impeccable.html dans votre navigateur.\nGardez cette fenêtre ouverte pendant les essais. Ctrl+C arrête le serveur.\nSi le port est déjà occupé par ce prototype, utilisez simplement le lien existant.\n\n'
exec python3 ../serve.py
