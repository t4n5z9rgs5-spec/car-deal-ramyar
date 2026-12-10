# Car Deal

Svensk webbapp för att hitta underprissatta begagnade bilar på Blocket och räkna ut en realistisk vinst. Den är byggd för en användare, fungerar på mobilen och kan installeras som PWA.

Startvyn visar en 3D-bil, Toy Car, public domain (CC0) av Guido Odendahl (modell) och Eric Chadwick (material och scen), från [Khronos glTF Sample Assets](https://github.com/KhronosGroup/glTF-Sample-Assets/tree/main/Models/ToyCar).

Gratis drift utan betalkort beskrivs i [docs/GRATIS-HOSTING.md](docs/GRATIS-HOSTING.md). Sätt `TURSO_DATABASE_URL` och `TURSO_AUTH_TOKEN` för Turso. Utan dem används en lokal SQLite-fil.

Appen läser Blockets publika sök-API på servern, inte i webbläsaren. Sökningar delas i skivor så att taket på 2 500 träffar per sökning inte döljer bilar. Nya annonser läses ungefär varje minut tills sidan överlappar det som redan finns. Ett fullt svep går igenom alla märken och modeller och jämför antalet mot Blocket.

Värderingen bygger i första hand på liknande annonser i den egna databasen: samma modell, bränsle och växellåda, motor och drivning när de finns, årsmodell ±1 och liknande miltal. Extremvärden tas bort. Miltal och år justeras när underlaget räcker. Privat- och företagsannonser visas var för sig. Eftersom köp och försäljning sker privat används privatutrop som försäljningspris när det finns minst fem sådana jämförelser.

Standard är ingen moms och noll kronor i kostnader. Vinst = förväntat försäljningspris − annonspris. Minsta vinst i fyndlistan är 10 000 kr. Allt går att ändra. Bilar som inte kan värderas ligger kvar i en egen lista med orsaken.

## Köra lokalt

Kräver Node.js 22 eller nyare.

```bash
cp .env.example .env
# Sätt ett eget CARDEAL_PASSWORD i .env
npm install
npm test
npm run build
npm start
```

Öppna http://127.0.0.1:8787 . Databasen är en SQLite-fil i `data/cardeal.db`. Ingen separat databasserver behövs.

## Car.info

Gratiskontot räcker. Det finns ingen publik API-nyckel. Appen loggar in med samma formulär som sajten (`auth.car.info`, användarnamn och lösenord) och läser värderingssidan. Den löser inte captcha, går inte förbi inloggningsvägg och hämtar inte PRO-fält.

Sätt på servern, aldrig i koden:

- `CARINFO_USERNAME`
- `CARINFO_PASSWORD`
- `CARINFO_DAILY_QUOTA` (standard 12 exakta värderingar per dygn)
- `CARINFO_PLATE_QUOTA` (standard 30 faktauppslag per dygn)

Uppslagen sparas länge (fakta 30 dagar, värdering 21 dagar) och används först på nya bilar som redan klarar vinstgränsen på Blocket-jämförelser, plus när du slår upp en enstaka bil. Utan konto fungerar Blocket-värderingen ändå.

Car.info skriver att yrkesmässig användning kräver kommersiell licens. Kontot som används här är ett gratis privatkonto, med flit.

## Driftsättning utan databasavgift

Processen måste vara igång hela tiden. Gratisnivåer som somnar (till exempel Render free) missar nya annonser och larmar om avstannad avläsning.

1. En alltid-på maskin med Node 22: en liten VPS, en dator hemma, eller Oracles always-free-instans.
2. SQLite på en disk som överlever omstart (`CARDEAL_DATA_DIR=/data`).
3. HTTPS framför appen, annars fungerar inte push i telefonen. Caddy eller nginx räcker.
4. Sätt `PUBLIC_URL` till den riktiga adressen, till exempel `https://cardeal.example.se`.

Docker:

```bash
docker build -t car-deal .
docker run -d --name car-deal -p 8787:8787 \
  -e CARDEAL_PASSWORD='ett-långt-lösenord' \
  -e PUBLIC_URL='https://cardeal.example.se' \
  -e CARINFO_USERNAME='...' \
  -e CARINFO_PASSWORD='...' \
  -v cardeal-data:/data \
  car-deal
```

systemd, i korthet: `WorkingDirectory` till repot, `EnvironmentFile` med lösenorden, `ExecStart=/usr/bin/npm start`, och `Restart=always`.

## Blocket

Blockets robots.txt säger att automatiserad och systematisk användning inte är tillåten utan skriftligt tillstånd. Sök-API:t är odokumenterat men används av deras egen sajt. Appen skickar ett identifierbart User-Agent, håller nere takten, backar vid 429 och stannar i 15 minuter vid 403 eller om svaret inte längre är JSON. Den byter inte identitet och kringgår inga spärrar. För löpande drift bör du ha Blockets tillstånd.

## Tester

```bash
npm test
```
