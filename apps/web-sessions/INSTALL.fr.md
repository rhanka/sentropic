# Installer Sessions IA @VERSION@ dans Edge ou Chrome

La personne qui utilisera l’extension ouvre sa session Windows. Elle garde son mot de passe.

1. Prenez `sessions-ia-@VERSION@.zip` dans le OneDrive indiqué par la personne. Comparez le résultat de `Get-FileHash -Algorithm SHA256 .\sessions-ia-@VERSION@.zip` avec l’empreinte reçue séparément.
2. Faites un clic droit sur le ZIP et choisissez « Extraire tout ». Gardez le dossier `sessions-ia` dans `C:\Users\<nom>`, hors de OneDrive. Edge utilise ce dossier à chaque démarrage.
3. Ouvrez `edge://extensions` dans Edge ou `chrome://extensions` dans Chrome. Activez « Mode développeur ».
4. Cliquez sur « Charger décompressé » et choisissez le dossier `sessions-ia`.
5. Dans « Détails », vérifiez la version @VERSION@ et comparez les autorisations à `PERMISSIONS.txt`. La liste indique aussi les sites que vous pourrez activer séparément. Le panneau ne contacte aucune adresse extérieure.
6. Ouvrez le menu Extensions et épinglez Sessions IA.
7. Cliquez sur l’icône Sessions IA. Le panneau doit afficher « Aucun site activé ». Laissez les sites désactivés.
8. Dans « Pages », cliquez sur « Ouvrir l’exemple », puis ajoutez un commentaire. Vérifiez que le message préparé s’affiche et que « Envoyer » reste indisponible.
9. Fermez et rouvrez le navigateur. S’il vous demande de garder l’extension, confirmez. Vérifiez que l’icône est toujours présente.
10. Écrivez à la personne « Installé, version @VERSION@ ».

**Si le navigateur, Windows ou l’antivirus refuse l’installation, arrêtez-vous.** Transmettez une image du message à la personne et laissez l’ordinateur dans cet état.

Pour retirer l’extension et ses textes, revenez à la page des extensions, cliquez sur « Supprimer » sous Sessions IA, puis effacez le dossier `sessions-ia`.

## Les cinq premières minutes

1. Ouvre Copilot, clique sur l’icône Sessions IA, puis sur « Activer Copilot ». Accepte l’accès au site quand Edge le demande.
2. Ouvre une conversation d’essai. Si le panneau indique « À montrer au plugin », clique sur « Montrer au plugin » et indique les commandes. Pour sélectionner le bouton « Arrêter », lance une réponse assez longue dans le site.
3. Clique sur « Ajouter conversation », nomme-la et choisis « Travail » pour ton compte de travail. Si la première question est déjà associée à cette adresse, ouvre une nouvelle conversation avec une autre première question.
4. Dans le panneau, envoie « Réponds seulement par bien reçu. » Vérifie que le message est indiqué comme envoyé et que la réponse est indiquée comme terminée.
5. Envoie « Écris une liste numérotée de 40 animaux. » Clique sur « Arrêter » pendant la réponse et vérifie qu’elle s’arrête dans la page.

Si le site a changé et que les commandes doivent être indiquées à nouveau, clique sur « Montrer au plugin ». Si le problème revient, utilise « Enregistrer structure ». Le filtre peut laisser passer un nom ou un fragment d’identifiant dans un nom de classe, d’attribut ou de repère de test. Relis le JSON et partage-le seulement s’il ne contient aucune information personnelle ou de travail.
