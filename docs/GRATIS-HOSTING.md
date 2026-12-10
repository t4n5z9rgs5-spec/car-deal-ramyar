# Car Deal utan betalkort

Render kräver nu ett kort även för Free, med en kontroll på 1 dollar. Den vägen är stängd. Den här uppsättningen använder bara tjänster som går att starta utan kort.

Kontrollerat 10 december 2026.

| Del | Tjänst | Kort vid start |
| --- | --- | --- |
| Webb och API | [Cloudflare Workers](https://developers.cloudflare.com/fundamentals/account/create-account/) med statiska filer | Nej. Kontot skapas med e-post och lösenord. Workers Free är standard och kostar 0. Kort frågas först om du uppgraderar. |
| Avläsning och värdering | [GitHub Actions](https://docs.github.com/en/actions/concepts/billing-and-usage) på det publika repot | Nej. Vanliga runners på ett publikt repo är gratis utan minut-tak. |
| Databas | [Turso Free](https://turso.tech/pricing) | Nej. Databasen `libsql://car-deal-ramyarali.aws-eu-north-1.turso.io` finns redan. |

Det som inte duger:

- Render Free: kort krävs för kontrollen på 1 dollar.
- Koyeb: kort krävs, med en reservering på 29 dollar. [Koyebs pris-FAQ](https://www.koyeb.com/docs/faqs/pricing).
- Hugging Face Docker eller CPU Basic: ett gratis konto får inte skapa den sortens Space. Det kräver PRO, som betalas med kort. [Spaces](https://huggingface.co/docs/hub/spaces-overview).
- Deno Deploy: gratisgränsen är låst tills ett kort kopplas, och tjänsten är på väg att stängas.
- Zeabur Free: inget kort, men tjänsten somnar vid inaktivitet. [Zeabur Free](https://zeabur.com/docs/en-US/pricing/free-plan).
- Vercel Hobby: dokumentationen säger att planen är gratis, men inte tydligt att inget kort krävs vid registrering. Den används inte här.
- Netlify Free: inget kort, men den är till för webbplatser med en månadspott, inte en avläsning som ska gå hela tiden.

## Så hänger det ihop

GitHub Actions läser Blocket, värderar bilarna och skriver till Turso. Ett jobb loopar i ungefär 5,5 timmar och startar sedan nästa jobb själv. Bara ett jobb körs åt gången. Ett schema var sjätte timme startar om kedjan om den dör.

Cloudflare Workers servar den svenska webbappen, inklusive 3D-startsidan, och ett litet API som läser samma Turso-databas. Värderingen är redan gjord när sidan läser den. Notiser skickas från Actions, inte från Cloudflare. Lösenordet jämförs mot hemligheten `CARDEAL_PASSWORD`.

Workers Free har 100 000 anrop per dag, 10 millisekunder CPU per anrop och 50 underanrop. Väntan på Turso räknas inte som CPU. Därför görs den tunga värderingen i Actions. [Workers-gränser](https://developers.cloudflare.com/workers/platform/limits/).

## Fördröjning

Medan ett Actions-jobb lever ses en ny annons inom ungefär en minut, samma takt som tidigare. När jobbet byts tar det oftast under någon minut tills nästa har startat. Schemat kan dröja längre: GitHub skriver att schemalagda jobb kan försenas när belastningen är hög, särskilt vid hela klockslag. Därför ligger backupen på minut 17 var sjätte timme, och den vanliga kedjan använder `workflow_dispatch`, inte cron.

Om GitHubs IP-adresser blockeras av Blocket stannar avläsningen och täckningssidan visar det. Appen byter inte identitet och går inte runt en spärr. Nästa jobb får en annan maskin och försöker igen. En enstaka uppslagning från webbappen går via Cloudflare. Om den blockeras står felet på sidan, och bilen värderas ändå om den redan finns i lagret.

## 60 dagar utan aktivitet

GitHub stänger av schemalagda arbetsflöden i ett publikt repo när det inte har funnits aktivitet på 60 dagar. [Dokumentationen](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/disable-and-enable-workflows). Kedjan via `workflow_dispatch` påverkas inte av det, så länge den lever. Backup-cronen gör det. Därför skriver backup-körningen en commit på grenen `crawl-heartbeat`. Det räknas som aktivitet och håller schemat vid liv. Missade körningar körs inte i efterhand. Om kedjan dött och schemat är av: Actions, Crawl, Enable workflow, och sedan Run workflow.

## Konton

1. GitHub-kontot `t4n5z9rgs5-spec` finns redan. Repot är publikt: https://github.com/t4n5z9rgs5-spec/car-deal-ramyar
2. Cloudflare: https://dash.cloudflare.com/sign-up med e-post och lösenord. Lägg inte till ett kort.
3. Turso finns redan. Skapa en ny token i webbläsaren om den gamla inte finns kvar. Stäng av overages om frågan kommer.

## Hemligheter, bara namnen

I GitHub, Settings, Secrets and variables, Actions:

- `TURSO_DATABASE_URL`
- `TURSO_AUTH_TOKEN`
- `CARINFO_USERNAME`
- `CARINFO_PASSWORD`
- `PUBLIC_URL` (Cloudflares https-adress, behövs för notiser)
- `CARDEAL_PASSWORD` (samma lösenord som på Cloudflare)
- `CARINFO_DAILY_QUOTA` valfri, standard 12
- `CARINFO_PLATE_QUOTA` valfri, standard 30

`GITHUB_TOKEN` skapas av GitHub. Lägg den inte in själv.

På Cloudflare, Workers, car-deal, Settings, Variables and secrets. Samma namn:

- `TURSO_DATABASE_URL`
- `TURSO_AUTH_TOKEN`
- `CARDEAL_PASSWORD`
- `PUBLIC_URL`

Car.info-lösenordet ska inte ligga på Cloudflare. Avläsningen som använder det körs bara på GitHub.

## Steg

1. Hämta koden till GitHub-repot på grenen `main`. Arbetsflödet ligger i `.github/workflows/crawl.yml`.
2. Fyll i GitHub-hemligheterna ovan. `PUBLIC_URL` kan tillfälligt vara `https://example.com` och bytas när Cloudflare-adressen finns.
3. Actions, Crawl, Run workflow. Första körningen skapar tabellerna i Turso och push-nyckeln.
4. På din dator, i repot: `npm install`, `npm run build`, `npx wrangler login`, `npx wrangler deploy`. Wrangler frågar inte efter ett kort.
5. Kopiera adressen `https://car-deal.<konto>.workers.dev` till `PUBLIC_URL` både på Cloudflare och i GitHub-hemligheterna.
6. Öppna adressen, logga in med `CARDEAL_PASSWORD`, och lägg sidan på hemskärmen. Notiser slås på under Inställningar efter att första avläsningen har skapat nyckeln.
7. Låt Crawl stå på. Kedjan startar om sig själv. Schemat var sjätte timme är bara reserv.

Lokal utveckling utan Turso: lämna `TURSO_DATABASE_URL` tom och kör `npm start`. Då används en SQLite-fil.
