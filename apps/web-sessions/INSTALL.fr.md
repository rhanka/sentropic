# Installer Sessions IA @VERSION@ dans Edge ou Chrome

La personne qui utilisera l’extension ouvre sa session Windows. Elle garde son mot de passe.

1. Téléchargez `sessions-ia-@VERSION@.zip` depuis le OneDrive indiqué par la personne.
2. Faites un clic droit sur le ZIP et choisissez « Extraire tout ». Dans la fenêtre d’extraction, cliquez sur « Parcourir » et choisissez un emplacement dans votre dossier personnel Windows (`C:\Users\<nom>`), hors de OneDrive. Laissez le dossier extrait `sessions-ia` à cet emplacement. Le navigateur le charge à chaque démarrage.
3. Ouvrez `edge://extensions` dans Edge ou `chrome://extensions` dans Chrome. Activez « Mode développeur ».
4. Cliquez sur « Charger décompressé » dans Edge ou « Charger l’extension non empaquetée » dans Chrome. Sélectionnez le dossier extrait `sessions-ia`.
5. Ouvrez « Détails » et vérifiez la version @VERSION@. Voici à quoi servent les autorisations. Les libellés exacts dans Edge sont à vérifier pendant l’essai.

   - Garder les réglages et les conversations ajoutées sur cet ordinateur (`storage`).
   - Exécuter le code de l’extension dans les sites activés pour lire les conversations et envoyer des messages (`scripting`).
   - Ouvrir le panneau latéral de Sessions IA (`sidePanel`).
   - Vérifier périodiquement les dates d’expiration des autorisations et des données conservées (`alarms`).
   - Reconnaître le site de l’onglet actif lorsque vous cliquez sur l’icône Sessions IA (`activeTab`).

   `PERMISSIONS.txt` indique les sites pris en charge. L’extension demande l’accès à chaque site au moment où vous l’activez. Le panneau ne contacte aucune adresse extérieure.

6. Ouvrez le menu Extensions et épinglez Sessions IA.
7. Cliquez sur l’icône Sessions IA. Le panneau doit afficher « Aucun site activé ». Laissez les sites désactivés.
8. Dans « Pages », cliquez sur « Ouvrir l’exemple », puis ajoutez un commentaire. Vérifiez que le message préparé s’affiche et que « Envoyer » reste indisponible.
9. Fermez et rouvrez le navigateur. S’il vous demande de garder l’extension, confirmez. Vérifiez que l’icône est toujours présente.
10. Écrivez à la personne « Installé, version @VERSION@ ».

**Si le navigateur, Windows ou l’antivirus refuse l’installation, arrêtez-vous.** Transmettez une image du message à la personne et laissez l’ordinateur dans cet état.

Pour retirer l’extension et ses textes, revenez à la page des extensions, cliquez sur « Supprimer » sous Sessions IA, puis effacez le dossier `sessions-ia`.

## Les cinq premières minutes

1. Ouvrez Copilot, cliquez sur l’icône Sessions IA, puis sur « Activer Copilot ». Le navigateur vous demande d’autoriser Sessions IA à lire et modifier les données de Copilot (`copilot.cloud.microsoft`). Vérifiez ce nom avant d’accepter.
2. Ouvrez une conversation d’essai. Sur Copilot, affichez sa première question. Sur ChatGPT, Gemini, Claude ou Vibe, envoyez d’abord un message et laissez le site donner une adresse à la conversation. Si le panneau indique « À montrer au plugin », cliquez sur « Montrer au plugin » et indiquez les commandes. Pour sélectionner « Arrêter », lancez une réponse assez longue sur le site.
3. Cliquez sur « Ajouter conversation », nommez-la et choisissez « Travail » pour votre compte de travail. Cliquez sur « Lire » pour enregistrer les réponses. Si la conversation n’est plus reliée, ouvrez son onglet et cliquez sur « Relier ». Comparez le nom et les débuts des réponses avant de cliquer sur « Valider ».
4. Dans le panneau, envoyez « Réponds seulement par bien reçu. » Vérifiez que le message est indiqué comme envoyé et que la réponse est indiquée comme terminée.
5. Envoyez « Écris une liste numérotée de 40 animaux. » Cliquez sur « Arrêter » pendant la réponse et vérifiez qu’elle s’arrête dans la page.

Si le site a changé et que les commandes doivent être indiquées à nouveau, cliquez sur « Montrer au plugin ». Si le problème revient, utilisez « Enregistrer structure ». Le filtre peut laisser passer un nom ou un fragment d’identifiant dans un nom de classe, d’attribut ou de repère de test. Relisez le JSON et partagez-le seulement s’il ne contient aucune information personnelle ou de travail.

## Vérification facultative du ZIP

1. Faites un clic droit sur le ZIP dans l’Explorateur de fichiers et choisissez « Copier en tant que chemin d’accès ».
2. Dans le menu Démarrer, recherchez et ouvrez « Windows PowerShell ». Tapez `Get-FileHash -Algorithm SHA256 -LiteralPath`, ajoutez un espace, puis collez le chemin copié avec Ctrl+V. Appuyez sur Entrée.
3. Comparez les 64 caractères de la colonne `Hash` à l’empreinte SHA-256 reçue séparément. Si les deux empreintes diffèrent, arrêtez-vous et demandez une nouvelle copie du ZIP.
