# Værktøjer og manifestet

## `aula.discover`-manifestet

Agenter kalder `aula.discover` én gang og genbruger resultatet resten af sessionen. Manifestet fortæller agenten hvem brugeren er, hvilke børn man kan handle på vegne af, hvilke tredjeparts-widgets skolerne har konfigureret, og hvilke MCP-tools der skal kaldes:

![aula.discover-manifest pretty-printet](./demos/discover.gif)

Form:

```ts
{
  user: { name, username, identityName? },
  children: [{ id, name, userId?, institution: { id, name?, code? } }],
  apiVersion: 23,
  tokens: { expires_at, seconds_remaining },
  detectedWidgets: ['0001', '0029', '0030'],   // fra Aula's pageConfiguration
  capabilities: {
    profiles:      { summary, tools: ['aula.profiles.list'] },
    presence:      { summary, tools: ['aula.presence.today', 'aula.presence.templates'] },
    calendar:      { summary, tools: ['aula.calendar.events'] },
    messages:      { summary, tools: ['aula.messages.list_threads', 'aula.messages.new_since',
                                      'aula.messages.get_latest', 'aula.messages.get_thread',
                                      'aula.messages.find_recipients',
                                      /* + prepare/send_reply, prepare/send_thread med WRITE=1 */] },
    contacts:      { summary, tools: ['aula.contacts.groups', 'aula.contacts.parents'] },
    sensitive:     { summary, tools: ['aula.sensitive.prepare_read', 'aula.sensitive.read_thread',
                                      /* + prepare/send_reply med WRITE=1 */] },
    notifications: { summary, tools: ['aula.notifications.list'] },
    posts:         { summary, tools: ['aula.posts.list'] },
    ugeplan:       { summary, tools: ['aula.ugeplan.easyiq'] },          // kun den detekterede vendor
    opgaver:       { summary, tools: ['aula.opgaver.minuddannelse'] },
    ugebrev:       { summary, tools: ['aula.ugebrev.minuddannelse'] },
    huskelisten:   { summary, tools: ['aula.huskelisten.systematic'] },
    fravaer:       { summary, tools: ['aula.fravaer.tabulex_boern', ...] }       // Tabulex, widget 0047
  },
  usage: {
    cache, nameResolution, pickOne, timeWindows, language
  },
  rawRequestEnabled: false,
  writeEnabled: false
}
```

`capabilities[area].tools[0]` er altid det rigtige tool at kalde — når en skoles widgets detekteres, listes kun den matchende vendor, så agenten ikke famler ud over flere providers. Det inline `usage`-blok fortæller agenten hvordan den skal opføre sig (cache manifestet, fuzzy-match børnenavne, default til Europe/Copenhagen, svar på brugerens sprog).

## Følsomme beskeder

Aula lader personalet markere en tråd som følsom (helbred, private forhold og lignende), og den handler tit også om andre familiers børn. Som standard tilbageholder `aula-mcp` dem, så AI'en kun ved, at de findes:

- `aula.messages.list_threads` og `new_since` viser rækken med `thread_ref`, læst/ulæst, tidspunkt og `webUrl`, plus `sensitive: true` og `withheld: true`. Emne, afsender, deltagere, indhold og Aulas rå id er fjernet.
- `aula.messages.get_thread`, `get_attachment`, `get_latest`, `mark_read` og svar-værktøjerne afviser tråden, før noget hentes.
- `aula.notifications.list` fjerner titel og tekst fra notifikationer om følsomme beskeder.

En tråd regnes som følsom, hvis Aula markerer den på trådlisten, i selve tråden, eller hvis Aula kræver ekstra MitID for at åbne den. Serveren husker de tråde, den har set markeret, så alle værktøjerne bruger den samme viden, også når en senere liste ikke længere har markeringen.

Agenten bliver bedt om at fortælle dig, at der ligger en følsom besked, og at du kan læse den i Aula. Vil du have agenten til at læse den, går det kun gennem `aula.sensitive.*`, som virker uden flag: `aula.sensitive.prepare_read(thread_ref)` åbner intet og giver tidspunkt og link (ikke emnet), agenten spørger dig, og først efter dit ja åbner `aula.sensitive.read_thread` tråden. Bagefter tilbageholder de almindelige værktøjer den stadig. Svar (`WRITE=1`) går gennem `aula.sensitive.prepare_reply` / `send_reply` og åbner aldrig tråden.

Sætter du `AULA_MCP_SENSITIVE=1`, viser listen emne og afsender for følsomme tråde, og `sensitiveEnabled` i manifestet bliver `true`. Listen henter stadig aldrig deres tekst. `aula.raw_request` (`AULA_MCP_RAW=1`) går uden om filteret, så endnu en grund til ikke at slå den til til daglig.

### Forskel fra upstream

README'en er upstreams tekst og beskriver upstream: dér slår `AULA_MCP_SENSITIVE=1` følsomme beskeder til i fuld længde, og uden flaget går kun tilstedeværelsen videre. Denne fork afviger to steder:

- **Med flaget** viser listen emne og afsender, men henter aldrig teksten, og `aula.messages.get_latest` tilbageholder stadig en følsom tråd. Teksten læses gennem `aula.sensitive.*`.
- **Uden flaget** kan AI'en alligevel læse en følsom tråd, men kun gennem `aula.sensitive.prepare_read` → dit udtrykkelige ja → `aula.sensitive.read_thread`. Før dit ja ser den kun tidspunkt og link. Et svar gennem `aula.sensitive.prepare_reply` viser antal modtagere, din tekst, tidspunkt og link, men hverken emne eller navne.

## Beskeder og kontakter

- **Læse:** `aula.messages.list_threads` / `new_since` / `get_latest` / `get_thread` adresserer tråde med en `thread_ref`. Læsning markerer aldrig en tråd som læst i Aula.
- **Kun de omtalte beskeder:** `aula.messages.get_latest(thread_ref, mode, n?, mark?)` returnerer kun de valgte beskeder med afsender, tidspunkt, hele teksten og vedhæftningernes navne, plus trådens emne: `latest` (nyeste), `latest_unread` (de ulæste, højst 10) eller `latest_n` med `n` 1–10. `get_thread` returnerer hele tråden (målt 2026-11-15: 50.438 tegn for én besked på fire linjer). `mark: 'read'` (`WRITE=1`) flytter læsemarkøren efter læsningen. `mark: 'unread'` virker ikke: metoden fra Aulas egen app (`messaging.updateSubscriptionStatus`) gav HTTP 400 fra Aula, målt 2026-11-23. Kaldet svarer da `mark.error: 'aula_rejected'` med status, og beskederne kommer stadig med. En `thread_ref` fra en tidligere session giver `unknown_thread_ref` med næste skridt.
- **Kontakter (kun læsning):** `aula.contacts.groups(child_ids)` giver barnets grupper med en `group_ref` til `aula.messages.find_recipients`; `aula.contacts.parents` giver "Kontaktforældre"-visningen. Samme person får samme `person_ref` på tværs af grupper i sessionen. Hele medlemslisten for en gruppe giver `aula.groups.list` → `aula.contacts.list` (Aulas egne id'er, ingen `person_ref`). Alle kontakt-tools viser telefon, mail og adresse efter samme samtykkefilter (`contact-gate.ts`).
- **Finde en modtager:** `aula.messages.find_recipients` leder i en gruppe på navn OG rolle (evt. relation og barn) — aldrig på navn alene, for to forældre kan hedde det samme. Flere træffere giver kandidater, og agenten skal spørge brugeren.
- **Svare i en tråd** (`WRITE=1`): `aula.messages.prepare_reply` sender intet og returnerer en preview med alle modtagere; `aula.messages.send_reply` sender og læser tråden tilbage (`verified` kræver en besked, der ikke var der før afsendelsen).
- **Ny tråd** (`WRITE=1`): `aula.messages.prepare_thread(person_refs, subject, text)` krydstjekker hver modtager mod Aulas egen modtagersøgning — søgningen skal returnere personen under samme id, navn og rolle som kontaktlisten, ellers intet udkast. Kun forældre og personale, aldrig alias-profiler, højst 5 modtagere, ingen grupper, aldrig følsom, ingen vedhæftninger. `aula.messages.send_thread` sender og bekræfter ved at finde tråden igen med teksten og alle modtagere.

## Skrive-værktøjer

`aula-mcp` er read-only som standard. Sætter du `AULA_MCP_WRITE=1`, registreres skrive-værktøjerne, og `writeEnabled` i manifestet bliver `true`. De rører rigtige data i Aula, så de sidder bevidst bag et flag: en agent skal ikke kunne omlægge dit barns hentetid eller sende en besked, uden at du har slået det til.

| Tool | Hvad det gør |
| --- | --- |
| `aula.presence.set_template` | Opretter eller overskriver et barns komme/gå-skabelon for én dag: afleveringstid, hentetid, henteform (`picked_up_by` "Hentes af", `self_decider` "Selvbestemmer", `send_home` "Sendes hjem", `go_home_with` "Går hjem med") og evt. en ugentlig gentagelse. Læse-toolet `aula.presence.templates` viser den nuværende plan og er altid slået til. |
| `aula.presence.report_sick` | Melder et barn sygt for i dag. Institutionen får besked. |
| `aula.messages.reply` | Svarer i en eksisterende tråd. Kaldes altid først uden `send` og returnerer en forhåndsvisning, som skal vises til brugeren, før svaret sendes. |
| `aula.messages.mark_read` | Markerer en tråd som læst i Aula. At læse en tråd via `aula.messages.get_thread` flytter ikke Aulas læst-markør. |
| `aula.messages.prepare_reply` / `send_reply`, `prepare_thread` / `send_thread` | Svar og ny tråd i to trin, se [Beskeder og kontakter](#beskeder-og-kontakter). |
| `aula.sensitive.prepare_reply` / `send_reply` | Svar i en følsom tråd uden at åbne den, se [Følsomme beskeder](#følsomme-beskeder). |
| `aula.fravaer.tabulex_meld_syg` | Melder et barn sygt i Tabulex ("Fravær - forældreindberetning", widget 0047). Tabulex er kun læse-verificeret live mod ét regnskab og én kommune; SSO-endpointet og widget-id'et antages at være nationalt faste, men det er ikke bekræftet på tværs af kommuner. |

`AULA_MCP_RAW=1` aktiverer desuden `aula.raw_request`, en escape-hatch til at kalde vilkårlige Aula-endpoints under udvikling. Slå den ikke til til daglig brug.
