# Hamilton Street Railway

Les **prochains passages des bus HSR** en temps réel et l’**état des lignes
B-Line et A-Line Express** près de chez vous, dans Gladys.

Intégration non officielle : elle n’est ni affiliée ni approuvée par la Ville
de Hamilton ni par la Hamilton Street Railway (HSR). Elle ne porte aucun logo
de la HSR ni de la Ville : la licence de données ouvertes de la Ville de
Hamilton n’en couvre ni les noms, ni les armoiries, ni les logos.

« Contains public sector Data made available under the City of Hamilton's
Open Data Licence » (contient des données du secteur public mises à
disposition sous la licence de données ouvertes de la Ville de Hamilton).

Elle a été lue contre les flux HSR réels, mais jamais testée dans une vraie
maison avec Gladys : dites-nous sur le forum Gladys comment elle se comporte
chez vous.

## Démarrer en 3 étapes

Aucune connaissance technique, aucun compte : **rien à créer, aucune clé**.

1. **Vérifiez l’adresse de votre maison dans Gladys** : _Paramètres →
   Maisons_. La maison doit avoir une position sur la carte. L’intégration
   s’en sert pour trouver les arrêts près de chez vous. La position reste dans
   votre Gladys.
2. **Installez l’intégration** depuis le catalogue des intégrations et
   acceptez l’accès à la position de la maison. Ouvrez sa page de
   configuration et cliquez sur **Enregistrer**, sans rien remplir.
3. Ouvrez l’onglet **Découverte** de l’intégration. Les 3 arrêts les plus
   proches de chez vous y sont proposés, avec leur nom et la direction de leurs
   lignes, ex. « HSR – King at Sherman (1 → University) », ainsi que
   l’appareil **HSR – Lignes express**. Cliquez sur **Ajouter** pour chacun de
   ceux que vous voulez.

C’est tout. Vous avez les **prochains passages** à chaque arrêt et l’état des
lignes express.

Le message en haut de la page de configuration dit quoi faire ensuite. Par
exemple : « Prêt : 3 arrêts et les lignes à ajouter. Ouvrez l’onglet
« Découverte »… ».

Les noms des appareils commencent par **HSR –** : faciles à retrouver dans la
liste des appareils de Gladys. Vous pouvez les renommer librement dans Gladys.

### Afficher les passages sur le tableau de bord

1. Ouvrez le tableau de bord, puis cliquez sur **Modifier**.
2. Ajoutez un widget et choisissez **Passages HSR**.
3. Choisissez l’arrêt, puis enregistrez.

Le widget **Lignes express HSR** s’ajoute de la même façon.

Les passages suivis en temps réel sont en vert. Les horaires prévus portent un
**~** et sont en gris : « ~12 min » veut dire « prévu dans 12 minutes ». Quand il
manque quelque chose à la liste, la carte le dit sous les passages.

## D’où viennent les passages

- **Bus** : les prévisions en temps réel de la HSR (GTFS-Realtime, ouvert,
  sans clé, sur le serveur de données ouvertes de la Ville de Hamilton), lues
  une fois par minute pour tous vos arrêts à la fois. La HSR les reconstruit
  chaque minute : elles sont lues au plus une fois par reconstruction.
- **Numéros de ligne** : la HSR donne à ses lignes de nouveaux numéros
  internes à chaque changement de service (quelques fois par an).
  L’intégration lit l’archive des horaires HSR (5 Mo) pour les connaître : au
  plus une fois par jour, et seulement si elle a changé (sinon le serveur
  répond « non modifiée » en quelques octets). Un flux qui nomme une ligne
  inconnue la fait revérifier, au plus tôt une heure après le dernier essai.
  La table est gardée dans le stockage de l’intégration : un redémarrage ne la
  retélécharge pas tant que ce stockage se lit et s’écrit (sinon, pas avant
  10 minutes de fonctionnement). Lors d’un changement de service, la table
  précédente est gardée aussi : les anciens numéros restent lus jusqu’à la
  version suivante.
- **Bus pas encore annoncés** : La HSR n’annonce un bus que 10 à 20 minutes avant
  son départ du premier arrêt. Les autres viennent des **horaires** de l’arrêt (en
  gris, avec un **~**). Un bus n’apparaît qu’une fois : dès qu’il est suivi, sa
  prévision remplace l’heure prévue. Un bus en retard à son premier arrêt quitte
  la liste 30 secondes après son heure prévue, et revient quand la HSR le suit. Une
  course annulée, un bus déjà passé en avance et un bus qui finit sa course à
  votre arrêt ne sont pas affichés.
- **Les horaires, les directions et les descriptions des arrêts** viennent de
  Transitous, un service communautaire gratuit. Chacun de vos arrêts l’interroge
  une fois par demi-heure (48 requêtes par jour) ; un arrêt filtré sur une ligne
  dans un grand terminus, jusqu’à trois fois de plus, pour trouver une ligne rare.
  Les arrêts suggérés et ceux que vous cherchez le sont environ une fois par jour.
  Un redémarrage de l’intégration le réinterroge.
- **Si les horaires ne répondent pas**, ou ne couvrent pas ce jour, les bus suivis
  restent affichés, avec « (liste incomplète) » dans le résumé. Si aucun bus suivi
  n’arrive non plus, l’arrêt dit que les passages sont inconnus, jamais « aucun
  passage » à tort. Les horaires sont redemandés quelques minutes plus tard, puis de
  moins en moins souvent tant que la panne dure (toutes les 6 heures au plus long). Un arrêt
  refusé alors que les autres ont leur réponse est redemandé après 5 minutes, puis 10,
  20 et 30.
- **État des lignes express** : les alertes de service HSR, lues toutes les
  2 minutes.

Quand un serveur HSR répond par une erreur, est surchargé (HTTP 429, 5xx) ou ne répond
pas, l’intégration le laisse tranquille une minute, puis 2, 4… jusqu’à 6 heures, ou plus
si le serveur le demande (`Retry-After`, plafonné à 6 heures). Cette pause survit à un
redémarrage de l’intégration. Une lecture ratée ne change rien aux appareils ; après
environ 3 minutes (3 lectures ratées de suite au moins), ils affichent 999 et une ligne
vide (arrêts), `Inconnu` (lignes express) et « Pas de données pour l’instant » dans le
résumé, et la ligne d’état de l’intégration dit quand aura lieu le prochain essai, jusqu’à
la prochaine bonne lecture. Une ligne perturbée ou rétablie entre-temps lance ses scènes à
cette lecture. Au-delà de 5 minutes, le déclencheur de passage n’annonce pas en retard les
seuils franchis entre-temps. Les widgets et les actions de scène le disent aussi. Un flux
temps réel qui ne bouge plus (plus de 10 minutes, ou non daté) compte comme une lecture
ratée : ses prévisions ne sont jamais affichées. De même pour un arrêt filtré par ligne
dont tous les bus nomment des lignes que l’intégration ne connaît pas encore (juste après
un changement de service) : inconnu, pas « aucun passage ». Les flux HSR ont été coupés
plusieurs mois en 2024 : si cela se reproduit, les appareils affichent 999 / `Inconnu`
passé ces 3 premières minutes environ, pas des valeurs périmées.

## Surveiller d’autres arrêts (travail, école…)

Pour un arrêt loin de chez vous :

1. En bas de la page de configuration, cliquez sur **Trouver un arrêt**.
   Tapez une rue, un terminus ou le numéro de l’arrêt, ex. « King at
   Sherman » ou « Eastgate Terminal ».
2. La réponse liste les arrêts avec leur numéro et la direction de leurs
   lignes, ex. `2741 — King at Sherman (1 → University)`.
3. Copiez le numéro (`2741`) dans **Arrêts**, enregistrez, puis ajoutez
   l’arrêt dans l’onglet **Découverte**.

Le numéro est celui (4 positions) écrit sur le panneau de l’arrêt HSR et dans
les horaires (celui de _Bus Check_).

**Un numéro partagé par plusieurs arrêts.** Dans les données HSR, beaucoup de
numéros sont donnés à plusieurs arrêts distants, souvent sur une même rue
(2186 : Upper Gage at Royalvista, at Rymal et at Sinena). Un tel arrêt s’écrit
avec son numéro, un tiret et l’arrêt : `2186-2772` est Upper Gage at Rymal.
Si vous tapez le numéro seul, la ligne d’état de l’intégration liste les
arrêts derrière lui avec ce qu’il faut écrire ; **Trouver un arrêt** et les
suggestions près de chez vous donnent directement la forme complète.

### Pour aller plus loin

Le champ **Arrêts** accepte plusieurs numéros séparés par des virgules, un
filtre de lignes après `@` et un nom après `:`.

| Saisie                  | Signification                               |
| ----------------------- | ------------------------------------------- |
| `2741`                  | toutes les lignes qui passent à 2741        |
| `2741@10`               | la ligne 10 (B-Line Express) seulement      |
| `2741@1\|10`            | les lignes 1 et 10                          |
| `2741@1:Bus du travail` | la ligne 1, affichée « Bus du travail »     |
| `2186-2772`             | Upper Gage at Rymal, du numéro 2186 partagé |

Les lignes s’écrivent comme sur les panneaux, sans leurs zéros : `1`, `10`,
`20`, `X IND`.

## Ce que contient chaque appareil

**Arrêt :**

- **Prochain passage**, **Passage 2**… : les minutes d’attente, pour un bus suivi
  ou, à défaut, prévu. 999 veut dire aucun passage dans les 16 prochaines heures,
  ni en direct ni à l’horaire, ou pas de données pour l’instant (le résumé dit
  lequel des deux).
- **Ligne du prochain passage**… : la ligne (« 1 », « 10 »).
- **Prochains passages** : un résumé, ex. `1 3 min · 10 ~25 min` (« ~ » : prévu,
  non suivi).

**Lignes express :** pour la B-Line Express (10) et l’A-Line Express (20), un
**état** (`Normal`, `Perturbé`, `Avis` ou `Inconnu`) et le **message** de
l’alerte HSR. Pas de service, service réduit ou gros retards sont une
perturbation ; un détour ou toute autre annonce est un avis (la HSR publie
ainsi ses détours et ses fermetures d’arrêts). Les alertes qui ne visent qu’un
arrêt ne changent pas l’état d’une ligne. `Inconnu` : le flux d’alertes HSR a
plus de 10 minutes, n’a pas pu être lu depuis un moment, ou nomme une ligne
que l’intégration ne connaît pas encore (juste après un changement de
service) : elle n’est alors jamais affichée `Normal`.

## Scènes

**Déclencheurs :**

- **Passage imminent** : un bus **suivi en direct** descend sous 1, 2, 3, 5, 10 ou
  15 minutes. Exemple : « quand le 10 est à 5 minutes, allumer l’entrée ». Vos
  scènes existantes continuent de fonctionner, sans rien changer.
- **Passage imminent (au choix)** : le même, avec un choix de plus, **Passages
  pris en compte**. « Suivis en direct seulement », le réglage de départ, est le
  déclencheur ci-dessus. « Aussi les passages prévus, non suivis » compte aussi les
  heures marquées **~** : la scène peut alors partir pour un bus qui passera bien
  plus tard, ou déjà passé en avance.
- Pour les deux :
  - À chaque passage, un bus ne lance qu’une fois la scène pour un même nombre de
    minutes, même si son heure oscille, ou s’il est d’abord prévu puis suivi (redémarrer
    l’intégration l’oublie). Si Gladys refuse l’événement, il est renvoyé une seule
    fois, à la lecture suivante, s’il est encore vrai.
  - Un bus déjà sous ce nombre de minutes quand il arrive dans la liste ne lance
    pas la scène, ni un bus déjà parti.
  - Quand la HSR cesse de suivre un bus en approche, son heure prévue compte de
    nouveau pour « Aussi les passages prévus, non suivis », si le bus en était à
    2 minutes au plus.
  - **Ligne** : écrivez-la exactement comme sur le tableau, majuscules comprises
    (`10`, `X IND`). « x ind » ne lance jamais la scène.
  - La scène reçoit l’arrêt, la ligne, les minutes, **Suivi en direct** (oui/non) et
    **Suivi ou prévu** (en toutes lettres).
- **État d’une ligne modifié** : une ligne est perturbée, revient à la normale ou
  reçoit un avis. Exemple : « si la B-Line est perturbée, m’envoyer un
  message ».

**Actions :**

- **Lire les prochains passages** : ex. un message chaque matin « Votre 10
  passe dans {{minutes}} minutes ({{timing}}) ». Elle donne le premier passage même
  quand il est seulement prévu : **Suivi en direct** et **Suivi ou prévu** le disent,
  **Suivant suivi en direct** le dit pour le suivant. L’action échoue, plutôt que de
  répondre « 0 passage », quand la ligne demandée peut manquer à la liste.
- **Lire l’état d’une ligne** : renvoie l’état, le message HSR et `normal`
  (vrai ou faux).

## En cas de problème

| Message ou symptôme                                                          | Quoi faire                                                                                                                                                                                                                 |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| « placez l’adresse de votre maison »                                         | _Paramètres → Maisons_ : placez la maison sur la carte, puis enregistrez à nouveau la configuration de l’intégration.                                                                                                      |
| « Gladys n’a pas partagé la position de votre maison »                       | Réinstallez l’intégration et acceptez l’accès à la position, ou tapez des numéros d’arrêt.                                                                                                                                 |
| Rien dans l’onglet Découverte                                                | Lisez le message de la page de configuration : il dit ce qui manque.                                                                                                                                                       |
| « Le numéro d’arrêt … est donné à … arrêts différents »                      | Écrivez celui que vous voulez, comme le message le liste, ex. `2186-2772`.                                                                                                                                                 |
| « L’arrêt … n’est pas dans la liste des arrêts HSR »                         | Vérifiez le numéro sur le panneau. Un arrêt tout neuf arrive avec la version suivante de l’intégration.                                                                                                                    |
| « HSR a mal répondu ces derniers temps : prochain essai dans … »             | Rien à faire : l’intégration réessaie d’elle-même à ce moment ; les appareils affichent 999 / `Inconnu`.                                                                                                                   |
| Un arrêt reste à 999                                                         | Aucun passage dans les 16 prochaines heures, ou un filtre de lignes qui ne correspond à aucune ligne de l’arrêt.                                                                                                           |
| Un passage sans son numéro de ligne                                          | Juste après un changement de service HSR : les numéros de ligne reviennent dans l’heure.                                                                                                                                   |
| « (liste incomplète) », « Le service d’horaires (Transitous) ne répond pas » | Rien à faire : les bus suivis restent affichés. Les horaires sont redemandés, de moins en moins souvent tant que la panne dure (toutes les 6 heures au plus long).                                                         |
| « … n’est plus mis à jour depuis … min »                                     | Le flux de la HSR s’est arrêté : rien à faire, les appareils reviennent avec lui.                                                                                                                                          |
| « Le flux de données ouvertes de HSR a disparu », « … refuse le flux »       | La Ville a déplacé, retiré ou restreint son flux : suivez les mises à jour de cette intégration.                                                                                                                           |
| « … passages des lignes choisies inconnus »                                  | Juste après un changement de service, sur un arrêt filtré par ligne : les numéros reviennent dans l’heure.                                                                                                                 |
| La scène « Passage imminent » ne part pas                                    | Le bus n’était pas suivi en direct (**~**) : prenez « Passage imminent (au choix) » et choisissez « Aussi les passages prévus, non suivis ». Ou la **Ligne** n’est pas écrite comme sur le tableau (`X IND`, pas `x ind`). |

## Vie privée, données et licences

- La position de la maison ne sert qu’à chercher les arrêts proches, dans la
  liste d’arrêts fournie avec l’intégration : elle n’est envoyée nulle part.
- **« Contains public sector Data made available under the City of
  Hamilton's Open Data Licence »**
  ([City of Hamilton Open Data Licence v1.1](https://www.hamilton.ca/city-council/data-maps/open-data/open-data-licence-terms-and-conditions)) :
  la liste des arrêts (tirée du GTFS statique HSR, mise à jour à chaque
  version), la table des lignes du jour, le temps réel et les alertes. Les
  données sont fournies « telles quelles », sans garantie de la Ville de
  Hamilton. La mention est aussi affichée à la fin de la ligne d’état de
  l’intégration.
- Hamilton Street Railway, HSR, B-Line et A-Line sont des noms de la Ville de
  Hamilton ; cette intégration est non officielle, ni affiliée ni approuvée
  par elle, et ne porte aucun de ses logos.
- Horaires, directions et descriptions des arrêts : [Transitous](https://transitous.org/sources/),
  un service communautaire gratuit, à partir des données HSR.
- Code de l’intégration : licence Apache 2.0.
