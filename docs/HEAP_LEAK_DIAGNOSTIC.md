# Diagnostic fuite mémoire — app `com.tuya.zigbee` (Homey Pro 2019, OS 13.6.0)

Date : 2026-12-22 · Clone : `/home/jerome/git_projects/homey/tuya-debug` (upstream `JohanBendz/com.tuya.zigbee`, SHA `67c25a6` = Live 0.4.1)

## Méthode

Instrumentation du build 0.4.1 installé sur le box via `homey app run --remote` :

- `v8.getHeapStatistics()` + `getHeapSpaceStatistics()` (heap par espace V8)
- **heap snapshots V8** (`v8.writeHeapSnapshot`) après `global.gc()` forcé, transférés par stdout
  en chunks base64 avec **CRC32 par chunk** (le pipe stdout du box perd des caractères)
- **diff de snapshots** → agrégation par `(type, nom)` : compte + `self_size`
- **V8 sampling heap profiler** (`inspector` / `HeapProfiler.startSampling`)
- patches runtime sur `ZigBeeNode.sendFrame` et `HomeyClient.emit` pour compter les emits
  **résolus / rejetés / pending**
- census d'objets (walk du graphe, traversant `Map`/`Set`), census de listeners, état par device

## Faits mesurés

### 1. Le crash est un V8-OOM (SIGABRT), pas un OOM-killer

```
EXECARGV ["--expose-gc","--max-old-space-size=64"]
HEAPLIMIT 73400320   → 70 Mo
```

Le box plafonne le heap V8 de l'app à **64 Mo**. Insights `memusage` de l'app : 25,5 → 83,0 Mo
entre 23:00 et 08:45 (**+5,9 Mo/h**, strictement monotone, zéro restart) puis `null` à 08:50,
`exitSignal=SIGABRT`. → le heap V8 a atteint le plafond, V8 abort.

### 2. La fuite est dans le heap V8, et elle est localisée

Diff de deux snapshots V8 (S1 13:22:05 → S2 13:26:35, GC forcé avant chaque) :

```
dMB     dCount      A        B   type
0.180     224    15192   204248  string:HomeyClient.emit (/opt/.../homey-apps-sdk-v3/lib/HomeyClient.js:...)
0.062    1348      8400    73104  object:Buffer
0.057     230    26089    85977  native:system / JSArrayBufferData
0.050    2171    14008    66112  object:Promise
0.045    1945      7944    54624  hidden:system / PromiseReaction
+5 803 closures, +20 365 noeuds au total
```

Les strings `HomeyClient.emit` passent de 15 Ko à **204 Ko** (+224 strings, ×85).
Après `global.gc()` forcé, elles sont **réellement retenues** (pas du garbage en attente).

### 3. Mécanisme de rétention

`@athombv/homey-apps-sdk-v3/lib/HomeyClient.js` :

```js
async emit(uri, event, data) {
  const { stack = '' } = new Error();      // ← ~1 Ko de stack capturée à CHAQUE emit
  return new Promise((resolve, reject) => {
    this._socket.send({ type:'request', uri, event, data }, (error, result) => { ... });
  });
}
```

La stack n'est libérée que si le Promise est **settled**. Or les emits du canal Zigbee
ne se règlent jamais :

```
sendFrame : n=69  resolved=0  rejected=27   → 42 PENDING
capValue  : n=5   resolved=5  rejected=0    → le websocket fonctionne
raw.byEvent = { sendFrame: 69 }             → 100 % des emits Zigbee
```

Le SDK `manager/zigbee.js` ne fournit **aucun handler `sendFrame`** : `_onEvent()` ne traite
que `handleFrame`, tout le reste tombe dans `default: node.emit(event)` — un broadcast, sans
réponse. L'app envoie donc une *request* `sendFrame` que personne ne reply → le callback du
socket n'est jamais appelé → Promise pending → **stack (1 Ko) + Buffer + ArrayBuffer + closure
retenus à jamais**.

### 4. Qui envoie autant de frames

Chaîne de rétention (tops des stacks retenues, 242/267) :

```
HomeyClient.emit
  ← Object.emit (SDK manager/zigbee.js:170)
  ← ZigBeeNode.sendFrame
  ← Node.sendFrame (zigbee-clusters/lib/Node.js:55)
  ← Endpoint.sendFrame (zigbee-clusters/lib/Endpoint.js:94)
```

`Endpoint.handleFrame` (zigbee-clusters 2.4.1, ligne 140) envoie un **`defaultResponse`** à
chaque frame reçue → 1 emit → 1 Ko retenue.

Device responsable : `sirentemphumidsensor` (`d248be94-…`), le capteur temp/hum/sirène —
il envoie `dp=105` (température) **toutes les 10 s**, et son driver relance `queryAll()`
en boucle (3 sites : `onoff` l.199, `timeSync` l.350, `mcuVersionResponse` l.367).

### 5. Pourquoi les autres apps ne fuient pas

Elles n'utilisent pas `sendFrame` sur un canal sans réponse, ou émettent bien moins de frames
Zigbee. `com.frient` (21 devices Zigbee) émet peu ; le débit de `sendFrame` de l'app Tuya
(74/min mesuré) est la cause directe du volume de stacks retenues.

### 6. Cohérence des chiffres

| grandeur | valeur |
|---|---|
| `sendFrame` non résolus | 74/min (sans correctif), ~20/min (avec) |
| stack retenue par emit | ~1 Ko |
| fuite calculée | 74 × 60 Ko/h ≈ **4,4 Mo/h** (+ Buffers/closures ≈ 5,9 Mo/h) |
| fuite Insights mesurée | **5,9 Mo/h** ✔ |

## Correctifs possibles

### A. Côté app (rapide,.reduce la fuite de ~75 %)

`drivers/sirentemphumidsensor/device.js` : ne pas réarmer `queryAll()` en boucle.
Testé : 74 → 17-20 `sendFrame/min`, pending 47-68 au lieu de 79+.

### B. Ne pas répondre aux framesreceived (coupe la source du defaultResponse)

`zigbee-clusters` `Endpoint.handleFrame` : ne pas envoyer de `defaultResponse` quand la
commande n'exige pas de réponse (`frame.cmdId` en read/response → `disableDefaultResponse`).
Supprime la majorité des emits.

### C. Côté SDK / Athom (le vrai correctif)

`HomeyClient.emit` ne devrait pas capturer `new Error().stack` pour chaque request, et le
manager `zigbee` du box devrait **répondre** aux requests `sendFrame` (au lieu de les traiter
en broadcast). C'est un bug Athom, à remonter (issue #301 du repo upstream ou support Athom).

### D. Contournement immédiat

Restaurer le build store (fait) et surveiller : le box tuera l'app à ~10 h d'uptime.
Un `homey app restart` périodique évite le crash mais pas la fuite.

## État du box

- app **store** 0.4.1 réinstallée, `running`/`ready`, 19 apps
- 33 devices Tuya : 32 `ready=true`, 1 (`temperaturesensor_ths317`) `ready=null`
  (driver inexistant dans le build store — laissé intact, conformément à la demande)
- code de debug : `/home/jerome/git_projects/homey/tuya-debug/app.js` (à `git checkout`),
  driver `sirentemphumidsensor/device.js` restauré à l'identique
- scripts d'analyse : `/home/jerome/bin/tuya-{probe-decode,snap-diff,prof-analyze}.py`,
  collecteur `/home/jerome/bin/tuya-probe-collector.py`, données `/home/jerome/tuya-probe/`

## Issues remontées (2026-12-22)

| Repo | Issue | Sujet |
|---|---|---|
| `athombv/node-zigbee-clusters` | [#269](https://github.com/athombv/node-zigbee-clusters/issues/269) | **SDK/platform** : chaque frame Zigbee sans réponse retient ~1 Ko (stack `HomeyClient.emit`) → crash V8-OOM |
| `athombv/node-homey-zigbeedriver` | [#201](https://github.com/athombv/node-homey-zigbeedriver/issues/201) | **lib** : les boucles de re-arm (`setTimeout` + `queryAll`) créent un cycle lecture/écriture non borné ; timers non nettoyés dans `onDeleted()` |
| `JohanBendz/com.tuya.zigbee` | [#1668](https://github.com/JohanBendz/com.tuya.zigbee/issues/1668) | **app** : boucle `dataQuery` du driver `sirentemphumidsensor` (3 sites), présente aussi sur `develop-0.4.5` |
| `JohanBendz/com.tuya.zigbee` | [#301](https://github.com/JohanBendz/com.tuya.zigbee/issues/301) (commentaire) | cause racine identifiée, mesures,Versions, correctifs proposés — pas de nouvelle issue pour éviter le doublon |

Pas de doublon : `node-zigbee-clusters` et `node-homey-zigbeedriver` n'avaient aucune issue sur
la fuite mémoire / `sendFrame` ; l'app avait déjà #301 (même symptôme) et #1357 (poll intervals
smart plugs, CPU/température — sujet différent, non dupliqué).

Le SDK `homey-apps-sdk-v3` et le manager Homey ne sont pas publics → pas d'issue GitHub possible
pour le correctif racine. Rapport prêt à envoyer au support Athom :
`/tmp/ATHOM_SUPPORT_REPORT.md`.
