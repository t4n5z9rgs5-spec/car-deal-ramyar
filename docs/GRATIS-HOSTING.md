# Car Deal dygnet runt, utan betalkort

Valet är tre gratistjänster. Ingen av dem ska be om ett kort vid registrering.

| Del | Tjänst | Varför |
| --- | --- | --- |
| Appen | [Render](https://render.com) Free web service, Docker | HTTPS ingår. 512 MB RAM. 750 gratistimmar per arbetsyta och månad, vilket räcker för en tjänst som är vaken hela månaden. Inget kort krävs för gratisplanen. |
| Databas | [Turso](https://turso.tech/pricing) Free | SQLite i molnet, inget kort, ingen paus vid inaktivitet. 5 GB, 500 miljoner radläsningar och 10 miljoner radskrivningar per månad, 100 databaser. |
| Väckarklocka | [cron-job.org](https://cron-job.org/en/) | Helt gratis, upp till en gång i minuten. Anropet håller Render vaken. |

Hugging Face Docker Spaces kräver en betald plan. Render Postgres gratis löper ut efter 30 dagar och raderas sedan. Neon gratis har 1 GB och bara 100 beräkningstimmar per projekt och månad, och databasen somnar efter fem minuter. Supabase gratis har 500 MB och pausar projektet efter en vecka med för lite aktivitet. De räcker inte för ungefär 135 000 bilar som läses dygnet runt.

## Gränser, med källa

- Render Free, 512 MB RAM och 0 dollar: [render.com/pricing](https://render.com/pricing).
- Render somnar efter 15 minuter utan besök och vaknar på ungefär en minut. Lokal disk försvinner vid sömn och omstart. 750 timmar per månad. Mycket utgående trafik kan stänga av gratistjänsten: [render.com/docs/free](https://render.com/docs/free).
- Turso Free, inget kort, 5 GB, 500 miljoner läsningar, 10 miljoner skrivningar, 3 GB synk: [turso.tech/pricing](https://turso.tech/pricing).
- cron-job.org är gratis och kan köras varje minut. Ett anrop avbryts efter 30 sekunder: [cron-job.org/en/faq](https://cron-job.org/en/faq/).

En vaken tjänst i 31 dygn är 744 timmar. Det ligger under 750. Skapa inte en andra gratistjänst i samma arbetsyta, då tar timmarna slut.

## Konton du skapar

1. [Render](https://dashboard.render.com/register). E-post eller GitHub. Inget kort.
2. [Turso](https://turso.tech). GitHub. Inget kort. Stäng av overages om den frågan kommer, så att taket stoppar anrop i stället för att dra ett kort.
3. [cron-job.org](https://console.cron-job.org/signup). E-post. Inget kort.

Car.info-kontot har du redan. Det är gratiskontot, inte PRO.

## Turso

1. Skapa en databas, till exempel `car-deal`, i en region nära dig.
2. Skapa en token med läs- och skrivrätt.
3. Kopiera databasens URL. Den börjar med `libsql://`.

## Render

1. New, Web Service. Koppla repot, eller ladda upp det när det är publicerat.
2. Välj Docker och planen Free.
3. Health check path: `/health`.
4. Lägg in dessa hemligheter. Skriv inte in dem i koden.

| Namn | Värde |
| --- | --- |
| `CARDEAL_PASSWORD` | Ett långt lösenord som bara du kan |
| `PUBLIC_URL` | Adressen Render ger, till exempel `https://car-deal.onrender.com` |
| `TURSO_DATABASE_URL` | `libsql://...` |
| `TURSO_AUTH_TOKEN` | Token från Turso |
| `CARINFO_USERNAME` | Ditt Car.info-användarnamn |
| `CARINFO_PASSWORD` | Ditt Car.info-lösenord |
| `CARINFO_DAILY_QUOTA` | `12` |
| `CARINFO_PLATE_QUOTA` | `30` |
| `NODE_OPTIONS` | `--max-old-space-size=384` |

`PUBLIC_URL` måste vara https. Då fungerar notiser till telefonen. Öppna sidan på telefonen, logga in, gå till Inställningar och slå på notiser. Lägg den på hemskärmen via webbläsarens meny. Den är en PWA.

Lokalt, utan Turso, lämnar du `TURSO_DATABASE_URL` tom. Då används en SQLite-fil i `data/`.

## cron-job.org

1. Skapa ett cronjob.
2. URL: `https://din-adress.onrender.com/health`
3. Intervall: var 10:e minut. Det är oftare än Renders 15 minuters sömn, och anropet är litet.
4. Spara. Kör ett test. Svaret ska vara `{"ok":true}`.

`/health` läser inte databasen, så väckningen slösar inte Turso-läsningar.

## Vad som händer om den somnar eller startar om

Allt som måste finnas kvar ligger i Turso: bilar, sedda id, svepets pekare, prishistorik, Car.info-cache, dagsräknare och push-prenumerationer. Lösenord och push-nycklar ligger där också.

Vid start läser appen den sparade svep-pekaren och fortsätter. Den gör också en ikapp-läsning direkt och bläddrar tills den når annonser den redan har. En annons som lades upp under ett avbrott kommer med, så länge avbrottet är kortare än Blockets tak på de senaste 2 500 annonserna. Med ungefär 500 nya annonser i timmen är det omkring fem timmar. Ett vanligt avbrott på en minut vid omstart, eller femton minuter om pingern missar ett slag, ligger långt under det.

Håll ett fullt svep till ungefär ett per dygn. Varje svep skriver om raderna en gång, och gratiskontot har 10 miljoner skrivningar per månad. Räkningar på statussidan cachas i en timme så att de inte läser hela tabellen var femtonde sekund.

## Risker

- Render kan stänga av en gratistjänst som skickar ovanligt mycket trafik utåt, till exempel mot Blocket. Appen håller takten nere. Blir den avstängd finns bilarna kvar i Turso, och nästa start tar igen de nyaste annonserna.
- Blocket tillåter inte systematisk läsning utan skriftligt tillstånd. Det ändras inte av var appen körs.
- Turso räknar rader som läses, inte bara rader som visas. Oindexerade frågor bränner kvoten. Appen använder index och undviker att läsa in alla id i minnet.
- 750 timmar räcker till en vaken tjänst. En andra gratistjänst i samma arbetsyta gör att båda stängs av innan månaden är slut.
