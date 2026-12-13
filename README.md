# St Peters Församling – Leverantörsfakturor

Webbaserat system för mottagning, styrelseattest, dubblettkontroll, samlingsutskick (en sammanslagen PDF + sammanställning på sida 1 och i mejlet) samt full fakturaöversikt för **St Peters Församling**.

## Arbetsflöde

1. **Nyinkomna (`stpeterskyrka12@gmail.com`)**
   - Klicka `⋮ → Synka mejl` på rutan **Nyinkomna** (eller ladda upp en PDF via `⋮ → Manuell faktura`).
   - Endast obehandlade mejl i Inkorgen utan egna etiketter läses in.
   - Giltiga fakturor flyttas automatiskt till etiketten **`Mail Synkad`** i Gmail.
   - Övriga mejl och dubbletter importeras inte utan flyttas till **`Mail Ej Synkad`** (dubbletter flaggas även med varning).
2. **Attest (Styrelsen / Administratör)**
   - Granska PDF:en direkt i webbläsaren, ange ev. *Konto / kostnadsställe* och *Attestkommentar*, och välj **Attestera** (grön), **Avvakta** (gul), **Avfärda** (röd) eller **Ta bort**.
3. **Attesterade → Skicka till betalning**
   - Markera en eller flera attesterade fakturor i vänstra listan och klicka **Skicka till betalning**.
   - Systemet slår samman alla valda fakturor till **en enda PDF** med sammanställning på sida 1, skickar sammanställningen + PDF:en till redovisningsbyråns e-post, och skapar en samlad batchrad under **Skickade**.
4. **Fakturalista (Översikt)**
   - Växla till **Fakturalista** uppe till höger för sökning, datum-/statusfilter, sortering, Excel/CSV-export och multi-radering.

---

## Köra lokalt

```bash
npm install
npm run build
npm start
```

Öppna `http://localhost:4500`.

---

## Driftsättning i produktion (5-minutersguide med Render.com + Google App-lösenord)

### Steg 1 – Skapa Google App-lösenord för `stpeterskyrka12@gmail.com`
1. Logga in på `stpeterskyrka12@gmail.com` och gå till **Hantera ditt Google-konto → Säkerhet**.
2. Aktivera **2-stegsverifiering** (om det inte redan är påslaget).
3. Sök efter **Applösenord** (*App passwords*), skapa ett nytt med namnet `St Peters Fakturor` och kopiera det **16-teckens lösenord** Google visar.
4. Kontrollera i Gmail att etiketterna **`Mail Synkad`** och **`Mail Ej Synkad`** finns (de finns redan upplagda).

### Steg 2 – Lägg koden i ett privat GitHub-repo
```bash
git remote add origin https://github.com/<ditt-konto>/<ditt-privata-repo>.git
git push -u origin main
```

### Steg 3 – Driftsätt på Render.com (EU / Frankfurt)
1. Skapa konto på [render.com](https://render.com) och välj **New → Blueprint**.
2. Koppla ditt privata GitHub-repo — Render läser automatiskt `render.yaml` och skapar:
   - Webbapp (Docker + automatisk HTTPS)
   - PostgreSQL-databas (tabellerna skapas automatiskt vid första start)
   - Persistent disk (5 GB) för sparade PDF-fakturor och samlings-PDF:er
3. Fyll i de två miljövariablerna som Render frågar efter:
   - `GMAIL_APP_PASSWORD` → klistra in ditt 16-teckens Google App-lösenord
   - `ACCOUNTING_EMAIL` → redovisningsbyråns riktiga e-postadress
4. Klicka **Apply** — klart!

### Steg 4 – Sätt lösenord på alla användare
När sajten är igång online:
1. Logga in som **Ita Grossmann** eller **Solveig Högberg**.
2. Klicka på namnet uppe till höger → klicka på pennikonen (✏️) på varje användare och sätt ett starkt lösenord.
3. Alla API-anrop och PDF-filer är nu skyddade bakom signerade `HttpOnly`-sessionscookies.
