// Synthetic trial answers from ten.txt, forty.txt and para.txt.
export const answers = [
  `TJK11 Le dossier est un petit calcul de panier : lignes, remise, taxes et total.

TJK12 \`totalLigne\` multiplie le prix unitaire par la quantité ; le résultat n'a pas changé.

TJK13 \`total\` additionne les lignes, applique la remise, puis multiplie par (1 + TPS + TVQ), avec TPS à 5 % et TVQ à 9,975 %.

TJK14 \`remise\` soustrait le pourcentage comme s'il s'agissait d'un montant en dollars : c'est probablement un bogue, à confirmer avec l'auteur du code.

TJK15 \`dollars\` arrondit à deux décimales, ajoute « $ » et utilise un point comme séparateur décimal.

TJK16 Les deux tests attendent une virgule (« 114,98 $ », « 103,48 $ »), donc ils échouent à cause du format.

TJK17 Le calcul du second test correspond à la valeur attendue (103,48) ; seul le séparateur diffère.

TJK18 commandes.csv contient 400 commandes séparées par \`;\`, avec des quantités de 1 à 7 et des montants de 0,00 à 89,30.

TJK19 Aucun code du dossier ne lit commandes.csv ; c'est un jeu de données sans usage actuel.

TJK20 Fichiers : notes-TJK.md créé avec cinq lignes ; src/prix.js modifié à la ligne 13 seulement, sans effet sur le résultat.`,
  `TLG01 Le panier d'osier attend près de la porte.

TLG02 Une anse usée raconte des années de courses.

TLG03 Le panier de pique-nique garde une nappe à carreaux au fond.

TLG04 Au marché, le panier se remplit de tomates encore tièdes.

TLG05 Le panier du vélo tremble à chaque nid-de-poule.

TLG06 Une baguette dépasse toujours du panier le samedi matin.

TLG07 Le panier en fil métallique sert de corbeille à pain.

TLG08 Dans la cuisine, un panier de fruits attire les mains affamées.

TLG09 Le panier à linge attend le lundi, plein à ras bord.

TLG10 Sur la plage, le panier garde les coquillages et le sable.

TLG11 Le panier de Noël déborde de pommes et de noix.

TLG12 Un vieux panier sert de cachette aux chats du quartier.

TLG13 Le panier de la vendangeuse pèse lourd au bout du bras.

TLG14 Le panier à pain reste couvert d'un linge blanc.

TLG15 Dans le grenier, un panier de bobines attend son tour.

TLG16 Le panier de plage s'ouvre sur un pique-nique improvisé.

TLG17 Au supermarché, le panier métallique grince sur le carrelage.

TLG18 Une poignée de cerises tombe toujours au fond du panier.

TLG19 Le panier de l'épicier sent le basilic et le fromage.

TLG20 Sur le balcon, un panier de géraniums attend l'été.

TLG21 Le panier de l'enfant transporte les trésors du jardin.

TLG22 Une étiquette jaune indique le prix sur le panier de jonc.

TLG23 Le panier à couvercle protège les œufs du voyage.

TLG24 Le panier de cueillette se remplit en une heure à peine.

TLG25 Au bord du lac, le panier attend la pêche du matin.

TLG26 Le panier de l'écolier porte encore un cahier froissé.

TLG27 Un panier retourné devient parfois un petit tabouret.

TLG28 Le panier de la boulangerie garde l'odeur du levain.

TLG29 Dans la voiture, le panier glisse à chaque virage.

TLG30 Le panier de linge sèche au soleil de l'après-midi.

TLG31 Un panier de jonquilles embaume la salle à manger.

TLG32 Le panier de la ferme part chaque mardi pour la ville.

TLG33 La poignée du panier s'use à force d'être serrée.

TLG34 Au retour du marché, le panier pèse plus que prévu.

TLG35 Le panier de cuir reste accroché près de l'entrée.

TLG36 Une couverture pliée dort au fond du panier d'osier.

TLG37 Le panier à bouteilles tinte à chaque pas.

TLG38 Le panier de fraises attend sur la table de la cuisine.

TLG39 Le panier vide rappelle la liste oubliée à la maison.

TLG40 Quand le panier est plein, la journée peut commencer.`,
  `Le panier garde la trace de chaque article choisi, avec sa quantité, son prix unitaire et la remise qui s'applique, et le total se recalcule à partir des lignes plutôt que d'être saisi à la main, ce qui évite les écarts entre ce que la personne voit et ce que la caisse encaisse. Quand une ligne change, tout le reste suit, les taxes comprises, sans que personne ait à y penser.

Les deux tests échouent pour une seule raison : ils attendent une virgule comme séparateur décimal, alors que la fonction \`dollars\` écrit un point. Le calcul lui-même est juste, puisque la valeur attendue et la valeur obtenue ne diffèrent que par ce signe. Corriger l'affichage suffit donc, et il faut le faire à un seul endroit pour que tous les montants de la page restent écrits de la même façon.

Le fichier commandes.csv contient quatre cents commandes, mais aucun code du dossier ne le lit. Avant de le garder, demande à l'auteur s'il sert à un essai de charge ou s'il est resté là par oubli ; dans le premier cas une phrase dans README.md évitera la même question à la prochaine personne, dans le second il vaut mieux le retirer pour ne pas laisser croire que le calcul en dépend.`,
  '- entrée\n- sortie\n\n| tâche | état |\n| --- | --- |\n| dîner | prêt |',
  'Voici le code\n\n```js\nif (a < b && b > 0) return "🌻";\n```',
];
