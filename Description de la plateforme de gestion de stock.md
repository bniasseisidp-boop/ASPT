# Description de la plateforme de gestion de stock

Document de travail, 22 décembre 2026

## Objectif

Suivre les produits de l’entreprise (chaises, tables, bureaux, mouchoirs, etc.) dans chaque établissement ou secteur, de l’achat à la remise, avec une preuve signée et une traçabilité complète. La plateforme ne doit pas afficher d’informations incorrectes ; toute donnée non encore synchronisée doit être signalée.

## Utilisateurs et droits

- **Utilisateur :** personne approuvée par l’admin dans un établissement. Il fait ses demandes, suit leur statut et consulte ses décharges.
- **Gérant de stock :** il enregistre les entrées, accepte ou refuse les demandes et remet les articles. Il peut aussi saisir et valider un retrait pour un autre, uniquement si cette personne est approuvée par l’admin dans l’établissement.
- **Admin :** il crée et gère les établissements et les secteurs, les utilisateurs, les articles, les seuils et les destinataires des alertes email par secteur.
- **Super admin :** il surveille la sécurité et toute la traçabilité, configure le serveur SMTP et peut tester l’envoi.

## Stock

- Un stock séparé par établissement ou secteur.
- L’unité d’un article est choisie dans une liste de mesures courantes (comptage, conditionnement, poids, volume, longueur, surface et durée), avec la possibilité de saisir une autre unité.
- Chaque achat ou dépôt augmente le stock ; chaque retrait remis le diminue.
- Une réception saisie par erreur peut être corrigée ou annulée par un mouvement compensatoire ; le mouvement initial reste visible dans l’historique.
- Aucun retrait ne doit dépasser la quantité disponible. Hors connexion, les conflits sont signalés au gérant à la synchronisation.
- Les inventaires physiques permettent de corriger les écarts, avec le motif et l’auteur.

## Réapprovisionnement

Un article n’est enregistré qu’une seule fois. Pour le réapprovisionner, le gérant le choisit dans la liste, saisit la quantité reçue et l’établissement, puis valide.

- La quantité s’ajoute au stock existant, sans créer de doublon.
- Chaque entrée garde la date, l’auteur et, si besoin, le fournisseur et la facture ou le bon de livraison.
- La décharge de dépôt est générée pour signature.
- L’alerte s’arrête quand le stock revient au seuil ou au-dessus.
- À la création d’un article, la plateforme signale les noms identiques ou proches.

## Demandes et retraits

1. L’utilisateur fait sa demande avec son compte. L’admin ou le gérant peut aussi choisir un compte actif créé dans l’équipe et saisir la demande pour cette personne.
2. Le gérant l’accepte ou la refuse, avec la date et le motif du refus.
3. À la remise, le stock diminue.
4. Le receveur et le gérant signent, à l’écran ou sur papier (le scan est alors ajouté). Sans preuve signée, le retrait reste « en attente de signature ».
5. L’utilisateur voit dans son interface qu’il a pris l’article. Il peut confirmer ou contester ; une contestation est signalée à l’admin.

Proposition : le retrait d’un gérant pour lui-même est validé par une autre personne.

## Décharges

- Le bon imprimé reprend la fiche ASPT fournie : en-tête, date, titre souligné, bénéficiaire, département, direction, attestation, quantité, articles, objet, signatures et pied de page, sans ajout graphique.
- Numéro unique, date, établissement, articles, quantités, noms et signatures.
- Téléchargement en PDF, impression et envoi par email aux personnes concernées.
- Chaque bon est associé au mouvement correspondant et peut être imprimé ou enregistré en PDF. La prévisualisation ne vaut pas signature ; l’envoi par email et la signature électronique intégrée nécessitent les modèles et les coordonnées de l’entreprise.

## Alertes

Quand le stock atteint ou passe sous le seuil (5 par défaut, réglable par article), la plateforme affiche une alerte et envoie un email aux comptes actifs choisis par l’admin pour le secteur. Le super admin configure le serveur SMTP depuis l’administration ; les identifiants sont chiffrés en base et ne sont jamais renvoyés à l’interface. Un envoi de test est disponible.

Tant que le réapprovisionnement n’est pas enregistré et que le stock reste sous le seuil, un rappel email est envoyé chaque jour à l’heure choisie par l’admin (heure de Dakar). Il indique l’article, l’établissement, la quantité restante et l’action à faire : vérifier le besoin, puis enregistrer la réception. Les rappels s’arrêtent dès que le stock revient au-dessus du seuil.

## Rapport de fin de mois

L’admin, pour tous les secteurs, et le gérant, pour les siens, génèrent un rapport mensuel par secteur.

- **Bilan par article :** stock au début du mois, entrées, sorties, corrections d’inventaire et stock final.
- **Détail :** qui a pris quoi, en quelle quantité et à quelle date, les demandes refusées et les signatures en attente.
- **Comparaison :** écarts avec le mois précédent, en quantité et en pourcentage (sans pourcentage si le mois précédent est à zéro).
- **Graphiques :** consommation par article et par secteur, et évolution par rapport au mois précédent.
- **Conseils :** articles à réapprovisionner, hausses inhabituelles à vérifier, articles peu utilisés. Ils suivent des règles fixes et montrent les chiffres qui les justifient.
- **Export :** Word ou PDF, avec le logo et les informations de l’entreprise.

Le rapport est disponible sans connexion à partir des données présentes sur l’appareil. Il affiche alors la date de la dernière synchronisation et la mention « provisoire », car des opérations faites sur d’autres appareils peuvent manquer.

## Hors connexion

Les demandes, validations, retraits et signatures s’enregistrent sans internet, puis se synchronisent au retour de la connexion (au plus tard à la réouverture de l’application). Les emails partent alors. La date de la dernière synchronisation est affichée. La première connexion sur un appareil nécessite internet.

## Super admin et traçabilité

Journal non modifiable : qui a fait quoi, quand, sur quel élément, y compris les suppressions. Il enregistre aussi les connexions échouées, les tentatives de force brute et les autres activités suspectes détectées. Les suppressions archivent la donnée au lieu de l’effacer.

## Sécurité et fiabilité

- HTTPS, mots de passe hachés, double authentification pour tous à chaque nouvelle connexion, blocage après plusieurs essais.
- Accès limité selon le rôle et l’établissement.
- Données sauvegardées automatiquement dans le cloud, avec des tests de restauration.

## Connexions et sessions

- Chaque nouvelle connexion exige le mot de passe et un second code (application d’authentification ou email).
- Si le compte est déjà connecté sur un autre appareil, la personne concernée et l’admin sont alertés avant l’ouverture de la nouvelle session.
- La nouvelle session reste bloquée jusqu’à l’approbation de la personne depuis son premier appareil, ou de l’admin. En cas de refus, elle est rejetée.
- Chaque alerte, approbation ou refus est inscrit dans le journal, avec la date et l’appareil.
- Un appareil perdu ou hors connexion peut être déconnecté par l’admin ; la coupure s’applique dès qu’il se reconnecte.

## Interface

Simple, fluide, avec peu de couleurs, utilisable sur téléphone, tablette et ordinateur.

## Technique proposée

Application web installable en React et TypeScript, serveur NestJS, base de données PostgreSQL dans le cloud.

## Éléments à fournir

- Le logo.
- Les modèles de décharge de dépôt et de retrait.
- La liste des informations à saisir.
- Les établissements, les utilisateurs et les emails à alerter.
