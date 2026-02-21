# GTM Research Tool — Design Document

## Overview

A tool to research UK trade/service businesses (electricians, cleaners, gardeners, etc.) that operate multiple vans. Given a starting URL (review site listing, Google Business page, or company website), the tool crawls for related pages and social media accounts, enriches the data with Companies House records and social media posts, then uses AI vision to estimate team size and fleet count.

---

## Architecture

```
┌──────────────────────────────────────────────────────────────────┐
│                     Cloudflare Workers (Hono)                    │
│                                                                  │
│  ┌──────────┐  ┌──────────────┐  ┌───────────┐  ┌────────────┐ │
│  │ /research │  │ /research/:id│  │ /research/ │  │  /research/ │ │
│  │  (POST)   │  │   (GET)      │  │ :id/report │  │  list (GET) │ │
│  └─────┬─────┘  └──────────────┘  └───────────┘  └────────────┘ │
│        │                                                         │
│  ┌─────▼──────────────────────────────────────────────────────┐  │
│  │                    Research Pipeline                        │  │
│  │                                                            │  │
│  │  1. URL Intake & Classification                            │  │
│  │  2. Page Scraping (Browser Rendering)                      │  │
│  │  3. Link Discovery & Social Media Extraction               │  │
│  │  4. Social Media Enrichment (BrightData)                   │  │
│  │  5. Companies House Lookup                                 │  │
│  │  6. Image Collection & AI Vision Analysis (Gemini)         │  │
│  │  7. Business Intelligence Scoring                          │  │
│  └────────────────────────────────────────────────────────────┘  │
│                                                                  │
│  ┌────────────┐  ┌────────────┐  ┌────────────┐                 │
│  │  D1 (SQLite)│  │  KV Cache  │  │  R2 Images │                 │
│  └────────────┘  └────────────┘  └────────────┘                 │
└──────────────────────────────────────────────────────────────────┘
         │                │                │
         ▼                ▼                ▼
  ┌─────────────┐  ┌────────────┐  ┌─────────────────┐
  │ Companies   │  │ BrightData │  │ Gemini 2.5      │
  │ House API   │  │ API        │  │ Flash-Lite      │
  │ (free)      │  │ (social)   │  │ (vision)        │
  └─────────────┘  └────────────┘  └─────────────────┘
```

---

## Tech Stack

| Component             | Technology                              | Purpose                                      |
|-----------------------|-----------------------------------------|----------------------------------------------|
| Runtime               | Cloudflare Workers                      | Serverless edge hosting                      |
| Framework             | Hono                                    | Lightweight HTTP framework for Workers       |
| Database              | Cloudflare D1 (SQLite)                  | Persistent storage for research results      |
| Cache                 | Cloudflare KV                           | Cache API responses, dedup requests          |
| Image Storage         | Cloudflare R2                           | Store scraped images for analysis            |
| Browser Scraping      | @cloudflare/puppeteer (Browser Rendering) | Render JS-heavy pages, take screenshots    |
| HTML Parsing          | Cheerio                                 | Parse static HTML, extract links             |
| Social Media Data     | BrightData Web Scraper API              | Scrape social media posts and profiles       |
| Company Data          | UK Companies House REST API             | Verify limited companies, get officers/PSCs  |
| Vision / AI           | Google Gemini 2.5 Flash-Lite            | Analyse images for vans, people, branding    |
| Queue (optional)      | Cloudflare Queues                       | Async pipeline step orchestration            |

### Key Dependencies

```json
{
  "dependencies": {
    "hono": "^4.x",
    "cheerio": "^1.x",
    "@cloudflare/puppeteer": "latest",
    "@google/genai": "^1.x"
  }
}
```

BrightData and Companies House are called via plain `fetch()` — no SDK needed on Workers.

---

## External Services & Auth

| Service              | Auth Method           | Free Tier                       | Estimated Cost                   |
|----------------------|-----------------------|---------------------------------|----------------------------------|
| Companies House API  | HTTP Basic (API key)  | Entirely free, 600 req/5 min    | Free                             |
| BrightData           | Bearer token          | None                            | $3.00/1K requests (Pay As You Go)|
| Gemini 2.5 Flash-Lite| API key               | 15 RPM, 1000 RPD               | $0.10/1M input tokens            |
| Cloudflare Workers   | —                     | 100K req/day, 10ms CPU          | $5/mo paid plan                  |
| CF Browser Rendering | —                     | 10 min/day                      | $0.09/hr beyond free tier        |
| CF D1                | —                     | 5 GB storage                    | $5/mo paid plan                  |
| CF R2                | —                     | 10 GB, 1M writes, 10M reads    | Minimal overage                  |

**Total estimated cost**: ~$10-20/month for moderate usage (50-100 researches/month).

---

## Research Pipeline — Detailed Steps

### Step 1: URL Intake & Classification

Accepts a URL and classifies it into one of:

| URL Type              | Detection Pattern                                        | Strategy                              |
|-----------------------|----------------------------------------------------------|---------------------------------------|
| Google Business       | `google.com/maps`, `maps.google`, `g.co`, `goo.gl/maps` | Extract place ID, use structured data |
| Checkatrade           | `checkatrade.com/trades/`                                | Scrape profile, reviews, accreditations|
| TrustATrader          | `trustatrader.com/traders/`                              | Scrape profile, reviews               |
| Bark                  | `bark.com/`                                              | Scrape profile                        |
| Yell                  | `yell.com/biz/`                                          | Scrape listing                        |
| MyBuilder             | `mybuilder.com/`                                         | Scrape profile                        |
| Facebook Business     | `facebook.com/`                                          | Route to BrightData                   |
| Instagram             | `instagram.com/`                                         | Route to BrightData                   |
| Company Website       | Everything else                                          | Full crawl + link extraction          |

```typescript
function classifyUrl(url: string): UrlType {
  const hostname = new URL(url).hostname.replace('www.', '');
  if (hostname.includes('google.com') || hostname.includes('google.co.uk')) return 'google_business';
  if (hostname.includes('checkatrade.com')) return 'checkatrade';
  if (hostname.includes('trustatrader.com')) return 'trustatrader';
  if (hostname.includes('bark.com')) return 'bark';
  if (hostname.includes('yell.com')) return 'yell';
  if (hostname.includes('mybuilder.com')) return 'mybuilder';
  if (hostname.includes('facebook.com') || hostname.includes('fb.com')) return 'facebook';
  if (hostname.includes('instagram.com') || hostname.includes('instagr.am')) return 'instagram';
  return 'website';
}
```

### Step 2: Page Scraping

Use Cloudflare Browser Rendering to load the page and extract:

- **Business name** (from `<title>`, `<h1>`, meta tags, schema.org)
- **Phone number** (from `tel:` links, text patterns)
- **Email** (from `mailto:` links)
- **Physical address** (from schema.org, footer, contact page)
- **Service area** (from content analysis)
- **All internal links** (for crawling deeper pages: About, Team, Gallery, Fleet)
- **All external links** (for social media discovery)
- **All images** (for later vision analysis)

```typescript
interface ScrapedPage {
  url: string;
  title: string;
  businessName: string | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  internalLinks: string[];
  externalLinks: string[];
  socialLinks: SocialLinks;
  imageUrls: string[];
  schemaOrgData: any | null;
  rawHtml: string;
}
```

**Crawl depth**: Follow up to 10 internal links per domain, prioritising pages with keywords: `about`, `team`, `gallery`, `fleet`, `our-vans`, `meet-the-team`, `services`, `contact`.

### Step 3: Social Media Link Extraction

Extract social media profile URLs from the scraped pages using regex patterns and structured data.

**Sources checked (in priority order):**
1. Schema.org `sameAs` property in JSON-LD
2. `<a>` tags with `href` matching social media domains
3. Open Graph meta tags
4. Footer/header sections
5. Full-page regex scan

```typescript
interface SocialLinks {
  facebook: string | null;
  instagram: string | null;
  twitter: string | null;
  linkedin: string | null;
  tiktok: string | null;
  youtube: string | null;
  nextdoor: string | null;
}

const SOCIAL_PATTERNS: Record<string, RegExp> = {
  facebook:  /(?:https?:)?\/\/(?:www\.)?(?:facebook|fb)\.com\/(?!sharer)[A-Za-z0-9.]+\/?/gi,
  instagram: /(?:https?:)?\/\/(?:www\.)?(?:instagram\.com|instagr\.am)\/(?!p\/|reel\/|explore\/)[A-Za-z0-9_.]+\/?/gi,
  twitter:   /(?:https?:)?\/\/(?:www\.)?(?:twitter\.com|x\.com)\/@?(?!search|intent|share)[A-Za-z0-9_]+\/?/gi,
  linkedin:  /(?:https?:)?\/\/(?:[\w]+\.)?linkedin\.com\/(?:in|company)\/[A-Za-z0-9\-]+\/?/gi,
  tiktok:    /(?:https?:)?\/\/(?:www\.)?tiktok\.com\/@[A-Za-z0-9_.]+\/?/gi,
  youtube:   /(?:https?:)?\/\/(?:www\.)?youtube\.com\/(?:c\/|channel\/|user\/|@)[A-Za-z0-9_\-]+\/?/gi,
};
```

### Step 4: Social Media Enrichment (BrightData)

For each discovered social media profile, use BrightData's Web Scraper API to collect posts and profile data.

**BrightData Dataset IDs:**

| Platform   | Data Type       | Dataset ID                     |
|------------|-----------------|--------------------------------|
| Facebook   | Posts by profile | `gd_lkaxegm826bjpoo9m5`       |
| Facebook   | Profiles/Reels  | `gd_lyclm3ey2q6rww027t`       |
| Instagram  | Posts           | `gd_lk5ns7kz21pck8jpis`       |
| Twitter/X  | Posts           | `gd_lwxkxvnf1cynvib9co`       |
| LinkedIn   | Profiles        | `gd_l1viktl72bvl7bjuj0`       |

**Workflow:**

```typescript
async function collectSocialMedia(socialLinks: SocialLinks, env: Env): Promise<SocialMediaData> {
  const collections: Promise<any>[] = [];

  if (socialLinks.facebook) {
    collections.push(triggerBrightData(env, 'gd_lkaxegm826bjpoo9m5', [
      { url: socialLinks.facebook, num_of_posts: 20 }
    ]));
  }

  if (socialLinks.instagram) {
    collections.push(triggerBrightData(env, 'gd_lk5ns7kz21pck8jpis', [
      { url: socialLinks.instagram }
    ]));
  }

  // ... other platforms

  return Promise.allSettled(collections);
}

async function triggerBrightData(env: Env, datasetId: string, inputs: any[]): Promise<string> {
  const res = await fetch(
    `https://api.brightdata.com/datasets/v3/trigger?dataset_id=${datasetId}&format=json`,
    {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${env.BRIGHTDATA_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(inputs),
    }
  );
  const { snapshot_id } = await res.json<{ snapshot_id: string }>();
  return snapshot_id;
}
```

BrightData collections are **asynchronous** (trigger → poll → download). The pipeline stores snapshot IDs in D1 and polls for completion in subsequent steps.

### Step 5: Companies House Lookup

Search for the business as a limited company and retrieve officer/PSC data.

**API**: `https://api.company-information.service.gov.uk`
**Auth**: HTTP Basic with API key as username, empty password.
**Rate limit**: 600 requests per 5-minute window.

**Lookup strategy:**
1. Search by company name extracted from the website
2. Filter by `active` status
3. If a match is found, fetch:
   - Company profile (incorporation date, SIC codes, registered address)
   - Officers (directors, secretaries — names, appointment dates, occupations)
   - Persons with Significant Control (ownership structure)
   - Filing history (to gauge company activity/size)

```typescript
interface CompanyData {
  isLimited: boolean;
  companyNumber: string | null;
  companyName: string | null;
  status: string | null;
  incorporatedDate: string | null;
  sicCodes: string[];
  registeredAddress: any | null;
  officers: Officer[];
  pscs: PSC[];
  filingCount: number;
  lastAccountsDate: string | null;
  accountsCategory: string | null; // micro, small, medium, large
}

interface Officer {
  name: string;
  role: string;
  appointedOn: string;
  resignedOn: string | null;
  occupation: string | null;
  nationality: string | null;
}

interface PSC {
  name: string;
  notifiedOn: string;
  naturesOfControl: string[];
}
```

**Accounts category** is a strong signal for company size:
- **Micro-entity** = very small (likely 1-3 people)
- **Small** = growing (likely 3-15 people)
- **Medium/Large** = established (15+ people)

### Step 6: Image Collection & AI Vision Analysis

Collect images from all sources and analyse them with Gemini 2.5 Flash-Lite.

**Image sources:**
1. Website pages (team photos, gallery, fleet pages, hero images)
2. Social media posts (photos from BrightData results)
3. Google Business photos (if the input was a Google listing)

**Image processing pipeline:**
1. Download images → store in R2
2. Filter out logos, icons, and stock photos (by dimension: skip images < 200x200px)
3. Send to Gemini Flash-Lite for analysis
4. Aggregate results across all images

```typescript
const VISION_PROMPT = `Analyse this image from a UK trade/service business website or social media.
Return ONLY valid JSON with this structure:
{
  "vans_visible": <number of work vans/vehicles visible>,
  "van_details": [{"colour": "", "make": "", "branding_text": ""}],
  "people_visible": <number of people visible>,
  "people_details": [{"description": "", "wearing_uniform": true/false}],
  "is_team_photo": <true if this appears to be a deliberate team/staff photo>,
  "is_fleet_photo": <true if this appears to show the company fleet>,
  "company_name_on_vehicles": <any company name text readable on vehicles>,
  "image_type": "<team_photo|fleet|job_site|before_after|van_signage|other>",
  "confidence": <0.0 to 1.0>
}`;

async function analyseImage(imageBase64: string, mimeType: string, env: Env) {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent?key=${env.GEMINI_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{
          parts: [
            { inline_data: { mime_type: mimeType, data: imageBase64 } },
            { text: VISION_PROMPT },
          ],
        }],
        generationConfig: {
          responseMimeType: 'application/json',
        },
      }),
    }
  );
  return res.json();
}
```

**Cost**: ~258 tokens per image input. At $0.10/1M tokens, analysing 100 images costs ~$0.003.

### Step 7: Business Intelligence Scoring

Aggregate all collected data into a final assessment.

```typescript
interface BusinessReport {
  // Identity
  businessName: string;
  tradingAs: string | null;
  sourceUrl: string;
  websiteUrl: string | null;

  // Contact
  phone: string | null;
  email: string | null;
  address: string | null;
  serviceArea: string[];

  // Social presence
  socialLinks: SocialLinks;
  socialPostCount: number;
  lastSocialActivity: string | null;

  // Company status
  companyData: CompanyData | null;

  // Size estimates
  estimates: {
    peopleCount: PeopleEstimate;
    vanCount: VanEstimate;
    confidence: 'high' | 'medium' | 'low';
    reasoning: string[];
  };

  // Raw evidence
  imageAnalyses: ImageAnalysis[];
  scrapedPages: string[];
  dataCollectedAt: string;
}

interface PeopleEstimate {
  min: number;
  max: number;
  bestGuess: number;
  signals: Signal[];
}

interface VanEstimate {
  min: number;
  max: number;
  bestGuess: number;
  signals: Signal[];
}

interface Signal {
  source: 'website' | 'social_media' | 'companies_house' | 'image_analysis' | 'reviews';
  description: string;
  value: number;
  weight: number; // 0.0-1.0 confidence weight
}
```

**Estimation heuristics:**

| Signal                                    | Weight | What it indicates                          |
|-------------------------------------------|--------|--------------------------------------------|
| Team photo with N people                  | 0.9    | Direct people count                        |
| Fleet photo with N vans                   | 0.9    | Direct van count                           |
| N directors at Companies House            | 0.6    | Minimum people involved                    |
| Accounts category = "small"               | 0.5    | Likely 3-15 employees                      |
| "We have X vans" on website text          | 0.95   | Direct claim                               |
| Social media shows different vans         | 0.7    | Each unique van = +1 to count              |
| Review volume (>100/year)                 | 0.4    | High volume suggests multiple teams        |
| Multiple service areas listed             | 0.3    | More areas = likely more vans              |
| "Meet the team" page with N bios         | 0.85   | Direct people count                        |
| Job listings / "we're hiring"             | 0.5    | Growing, likely multi-van already          |

**Aggregation logic:**
- Take the maximum van count seen across all fleet/van photos (deduplicated by colour/branding where possible)
- For people, use the team photo count if available; otherwise sum unique individuals across sources
- Cross-reference with Companies House officer count as a floor
- Apply confidence based on how many independent signals agree

---

## Database Schema (D1)

```sql
-- Core research records
CREATE TABLE researches (
  id TEXT PRIMARY KEY,
  source_url TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  -- pending | scraping | enriching | analysing | complete | error
  business_name TEXT,
  website_url TEXT,
  phone TEXT,
  email TEXT,
  address TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT,
  error_message TEXT
);

-- Discovered social media links
CREATE TABLE social_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  research_id TEXT NOT NULL REFERENCES researches(id),
  platform TEXT NOT NULL,
  url TEXT NOT NULL,
  profile_data TEXT, -- JSON blob from BrightData
  brightdata_snapshot_id TEXT,
  snapshot_status TEXT DEFAULT 'pending',
  UNIQUE(research_id, platform, url)
);

-- Scraped pages
CREATE TABLE scraped_pages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  research_id TEXT NOT NULL REFERENCES researches(id),
  url TEXT NOT NULL,
  page_type TEXT, -- homepage | about | team | gallery | fleet | contact | review
  title TEXT,
  scraped_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(research_id, url)
);

-- Collected images
CREATE TABLE images (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  research_id TEXT NOT NULL REFERENCES researches(id),
  source_url TEXT NOT NULL,
  source_type TEXT NOT NULL, -- website | facebook | instagram | google_business
  r2_key TEXT, -- R2 storage key
  width INTEGER,
  height INTEGER,
  analysis_status TEXT DEFAULT 'pending', -- pending | analysed | skipped
  analysis_result TEXT, -- JSON from Gemini
  vans_detected INTEGER DEFAULT 0,
  people_detected INTEGER DEFAULT 0
);

-- Companies House data
CREATE TABLE company_data (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  research_id TEXT NOT NULL REFERENCES researches(id),
  company_number TEXT,
  company_name TEXT,
  status TEXT,
  incorporated_date TEXT,
  sic_codes TEXT, -- JSON array
  registered_address TEXT, -- JSON
  accounts_category TEXT,
  officers TEXT, -- JSON array
  pscs TEXT, -- JSON array
  is_match_confirmed INTEGER DEFAULT 0,
  UNIQUE(research_id, company_number)
);

-- Final estimates
CREATE TABLE estimates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  research_id TEXT NOT NULL REFERENCES researches(id),
  people_min INTEGER,
  people_max INTEGER,
  people_best_guess INTEGER,
  vans_min INTEGER,
  vans_max INTEGER,
  vans_best_guess INTEGER,
  confidence TEXT, -- high | medium | low
  reasoning TEXT, -- JSON array of reasons
  signals TEXT, -- JSON array of Signal objects
  UNIQUE(research_id)
);

CREATE INDEX idx_researches_status ON researches(status);
CREATE INDEX idx_images_research ON images(research_id, analysis_status);
CREATE INDEX idx_social_research ON social_links(research_id);
```

---

## API Endpoints

### `POST /research`

Start a new research from a URL.

**Request:**
```json
{
  "url": "https://checkatrade.com/trades/smithelectrical",
  "notes": "Optional notes about this lead"
}
```

**Response (202 Accepted):**
```json
{
  "id": "res_abc123",
  "status": "pending",
  "url": "https://checkatrade.com/trades/smithelectrical",
  "createdAt": "2026-02-21T12:00:00Z"
}
```

### `GET /research/:id`

Get research status and results.

**Response (200):**
```json
{
  "id": "res_abc123",
  "status": "complete",
  "businessName": "Smith Electrical Services Ltd",
  "websiteUrl": "https://smithelectrical.co.uk",
  "phone": "07700 900123",
  "email": "info@smithelectrical.co.uk",
  "socialLinks": {
    "facebook": "https://facebook.com/smithelectrical",
    "instagram": "https://instagram.com/smithelectrical"
  },
  "companyData": {
    "isLimited": true,
    "companyNumber": "12345678",
    "officers": [
      { "name": "John Smith", "role": "Director" },
      { "name": "Jane Smith", "role": "Secretary" }
    ]
  },
  "estimates": {
    "peopleCount": { "min": 4, "max": 8, "bestGuess": 6 },
    "vanCount": { "min": 3, "max": 5, "bestGuess": 4 },
    "confidence": "medium",
    "reasoning": [
      "Team photo on website shows 6 people in branded uniforms",
      "3 distinct branded vans visible across social media photos",
      "Companies House shows 2 directors, small company accounts",
      "Instagram post from Jan 2026 mentions 'our 4th van joining the fleet'"
    ]
  }
}
```

### `GET /research/:id/report`

Returns a formatted summary report (JSON or HTML).

### `GET /researches`

List all researches with pagination and status filtering.

```
GET /researches?status=complete&limit=20&offset=0
```

---

## Pipeline Orchestration

The research pipeline runs asynchronously. Each step is a separate phase stored in D1.

```
POST /research
    │
    ▼
┌─────────────────────┐
│ 1. CLASSIFY URL     │  Instant — determine URL type
└─────────┬───────────┘
          ▼
┌─────────────────────┐
│ 2. SCRAPE SOURCE    │  Browser Rendering — load page, extract data
│    + FOLLOW LINKS   │  Follow priority internal links (about, team, gallery)
└─────────┬───────────┘
          ▼
┌─────────────────────┐
│ 3. EXTRACT SOCIALS  │  Parse HTML for social media profile URLs
└─────────┬───────────┘
          │
          ├──────────────────────────────┐
          ▼                              ▼
┌─────────────────────┐    ┌─────────────────────┐
│ 4a. BRIGHTDATA      │    │ 4b. COMPANIES HOUSE │
│     Trigger social  │    │     Search + fetch   │
│     media scraping  │    │     company data     │
└─────────┬───────────┘    └─────────┬───────────┘
          │                          │
          ▼                          │
┌─────────────────────┐              │
│ 4c. BRIGHTDATA POLL │              │
│     Wait for social │              │
│     data to be ready│              │
└─────────┬───────────┘              │
          │                          │
          ├──────────────────────────-┘
          ▼
┌─────────────────────┐
│ 5. COLLECT IMAGES   │  Download images from website + social posts → R2
└─────────┬───────────┘
          ▼
┌─────────────────────┐
│ 6. VISION ANALYSIS  │  Send images to Gemini Flash-Lite → count vans/people
└─────────┬───────────┘
          ▼
┌─────────────────────┐
│ 7. SCORING          │  Aggregate all signals → produce estimates
└─────────────────────┘
```

**Implementation option A — Cloudflare Queues (recommended):**
Each pipeline step publishes to a queue that triggers the next step. This handles retries, backpressure, and allows long-running BrightData polls without hitting Worker CPU limits.

**Implementation option B — Durable Objects:**
A single Durable Object per research manages state transitions via alarms. Good for managing the BrightData polling loop.

**Implementation option C — Polling endpoint:**
Simpler: the client polls `GET /research/:id` and the Worker progresses the pipeline each time it's called. Least infrastructure but requires client-side polling.

**Recommended**: Use **Cloudflare Queues** for steps 1-3 and 5-7 (fast steps), and a **Durable Object with alarms** for step 4 (BrightData polling, which may take 30-120 seconds).

---

## Project Structure

```
gtm-research-tool/
├── wrangler.toml                # Cloudflare Workers config
├── package.json
├── tsconfig.json
├── src/
│   ├── index.ts                 # Hono app entry point, route definitions
│   ├── routes/
│   │   ├── research.ts          # POST/GET /research endpoints
│   │   └── report.ts            # GET /research/:id/report
│   ├── pipeline/
│   │   ├── classifier.ts        # Step 1: URL classification
│   │   ├── scraper.ts           # Step 2: Page scraping with Browser Rendering
│   │   ├── link-extractor.ts    # Step 3: Social media link extraction
│   │   ├── brightdata.ts        # Step 4a: BrightData trigger/poll/download
│   │   ├── companies-house.ts   # Step 4b: Companies House API client
│   │   ├── image-collector.ts   # Step 5: Download + store images in R2
│   │   ├── vision.ts            # Step 6: Gemini Flash-Lite analysis
│   │   └── scorer.ts            # Step 7: Business intelligence scoring
│   ├── services/
│   │   ├── browser.ts           # @cloudflare/puppeteer wrapper
│   │   ├── gemini.ts            # Gemini API client
│   │   └── db.ts                # D1 query helpers
│   ├── types/
│   │   └── index.ts             # TypeScript interfaces
│   ├── utils/
│   │   ├── social-patterns.ts   # Social media regex patterns
│   │   └── html-parser.ts       # Cheerio-based HTML parsing helpers
│   └── durable-objects/
│       └── research-runner.ts   # Durable Object for pipeline orchestration
├── migrations/
│   └── 0001_initial.sql         # D1 schema migration
└── test/
    ├── classifier.test.ts
    ├── link-extractor.test.ts
    └── scorer.test.ts
```

---

## Wrangler Configuration

```toml
name = "gtm-research-tool"
main = "src/index.ts"
compatibility_date = "2025-09-15"
compatibility_flags = ["nodejs_compat"]

[browser]
binding = "BROWSER"

[[d1_databases]]
binding = "DB"
database_name = "gtm-research"
database_id = "<generated-on-create>"

[[kv_namespaces]]
binding = "KV"
id = "<generated-on-create>"

[[r2_buckets]]
binding = "R2"
bucket_name = "gtm-images"

[[queues.producers]]
binding = "PIPELINE_QUEUE"
queue = "gtm-pipeline"

[[queues.consumers]]
queue = "gtm-pipeline"
max_batch_size = 1
max_retries = 3

[durable_objects]
bindings = [
  { name = "RESEARCH_RUNNER", class_name = "ResearchRunner" }
]

[[migrations]]
tag = "v1"
new_classes = ["ResearchRunner"]

[vars]
# Set via `wrangler secret put`
# BRIGHTDATA_API_KEY
# GEMINI_API_KEY
# COMPANIES_HOUSE_API_KEY
```

---

## Environment Variables (Secrets)

```bash
wrangler secret put BRIGHTDATA_API_KEY
wrangler secret put GEMINI_API_KEY
wrangler secret put COMPANIES_HOUSE_API_KEY
```

---

## Estimation Algorithm Detail

The scorer combines signals from all sources into weighted estimates:

```typescript
function estimateBusinessSize(data: CollectedData): Estimates {
  const vanSignals: Signal[] = [];
  const peopleSignals: Signal[] = [];

  // 1. Image analysis signals (highest confidence)
  const fleetPhotos = data.imageAnalyses.filter(a => a.is_fleet_photo);
  if (fleetPhotos.length > 0) {
    const maxVans = Math.max(...fleetPhotos.map(p => p.vans_visible));
    vanSignals.push({ source: 'image_analysis', value: maxVans, weight: 0.9,
      description: `Fleet photo shows ${maxVans} vans` });
  }

  const teamPhotos = data.imageAnalyses.filter(a => a.is_team_photo);
  if (teamPhotos.length > 0) {
    const maxPeople = Math.max(...teamPhotos.map(p => p.people_visible));
    peopleSignals.push({ source: 'image_analysis', value: maxPeople, weight: 0.9,
      description: `Team photo shows ${maxPeople} people` });
  }

  // 2. Count unique vans across all photos (by colour + branding)
  const uniqueVans = deduplicateVans(data.imageAnalyses);
  if (uniqueVans > 0) {
    vanSignals.push({ source: 'image_analysis', value: uniqueVans, weight: 0.7,
      description: `${uniqueVans} unique vans identified across all photos` });
  }

  // 3. Website text analysis (look for direct claims)
  const textClaims = extractTextClaims(data.scrapedPages);
  // e.g., "our fleet of 5 vans", "team of 8 engineers"
  textClaims.forEach(claim => {
    if (claim.type === 'van') vanSignals.push({ ...claim, weight: 0.95 });
    if (claim.type === 'people') peopleSignals.push({ ...claim, weight: 0.95 });
  });

  // 4. Meet the team page
  const teamPageBios = countTeamBios(data.scrapedPages);
  if (teamPageBios > 0) {
    peopleSignals.push({ source: 'website', value: teamPageBios, weight: 0.85,
      description: `"Meet the team" page lists ${teamPageBios} people` });
  }

  // 5. Companies House signals
  if (data.companyData?.isLimited) {
    const officerCount = data.companyData.officers.filter(o => !o.resignedOn).length;
    peopleSignals.push({ source: 'companies_house', value: officerCount, weight: 0.6,
      description: `${officerCount} active officers at Companies House` });

    // Accounts category
    const sizeMap: Record<string, number> = {
      'micro-entity': 2, 'small': 8, 'medium': 30, 'large': 100
    };
    const acctSize = sizeMap[data.companyData.accountsCategory || ''];
    if (acctSize) {
      peopleSignals.push({ source: 'companies_house', value: acctSize, weight: 0.4,
        description: `${data.companyData.accountsCategory} accounts category` });
    }
  }

  // 6. Social media activity signals
  // Multiple vans in social posts, job completion rate, etc.

  // Weighted aggregation
  const vanEstimate = weightedEstimate(vanSignals);
  const peopleEstimate = weightedEstimate(peopleSignals);

  return { vanEstimate, peopleEstimate, signals: [...vanSignals, ...peopleSignals] };
}

function weightedEstimate(signals: Signal[]): { min: number; max: number; bestGuess: number } {
  if (signals.length === 0) return { min: 1, max: 1, bestGuess: 1 };

  // Weighted average for best guess
  const totalWeight = signals.reduce((sum, s) => sum + s.weight, 0);
  const weightedSum = signals.reduce((sum, s) => sum + s.value * s.weight, 0);
  const bestGuess = Math.round(weightedSum / totalWeight);

  // Min/max from signal range
  const values = signals.map(s => s.value);
  const min = Math.max(1, Math.min(...values));
  const max = Math.max(...values);

  return { min, max, bestGuess: Math.max(min, Math.min(max, bestGuess)) };
}
```

---

## Text Extraction Patterns

For detecting direct claims about fleet/team size on websites:

```typescript
const FLEET_PATTERNS = [
  /(?:fleet|team)\s+of\s+(\d+)\s+(?:van|vehicle|truck)/i,
  /(\d+)\s+(?:van|vehicle|truck)s?\s+(?:on the road|in our fleet|strong)/i,
  /(?:we have|we run|we operate|running)\s+(\d+)\s+(?:van|vehicle)/i,
];

const TEAM_PATTERNS = [
  /(?:team|staff|crew)\s+of\s+(\d+)/i,
  /(\d+)\s+(?:engineer|technician|electrician|plumber|cleaner|operative|employee)s/i,
  /(?:we have|we employ|employing)\s+(\d+)\s+(?:staff|people|team member)/i,
  /(\d+)\s+(?:strong|members?\s+strong)/i,
];
```

---

## Implementation Phases

### Phase 1 — Foundation (MVP)
- Hono app with `POST /research` and `GET /research/:id`
- URL classification
- Basic web scraping with Browser Rendering (single page, no deep crawl)
- Social media link extraction
- Companies House lookup
- D1 storage
- Simple status page

### Phase 2 — Social Media & Vision
- BrightData integration for Facebook and Instagram posts
- Image collection pipeline
- Gemini Flash-Lite vision analysis
- R2 image storage
- Basic scoring algorithm

### Phase 3 — Deep Crawl & Enrichment
- Multi-page crawl (follow priority links)
- Text extraction for direct fleet/team claims
- Enhanced scoring with weighted signals
- Durable Object for pipeline orchestration
- Queue-based step progression

### Phase 4 — Polish & Scale
- Batch research (submit multiple URLs)
- HTML report generation
- KV caching for repeat lookups
- Rate limiting and API key auth for the tool itself
- Dashboard UI (optional, could be a simple Cloudflare Pages frontend)

---

## Risks & Mitigations

| Risk                                      | Mitigation                                             |
|-------------------------------------------|--------------------------------------------------------|
| Browser Rendering CPU limits              | Keep scraping minimal; use Cheerio for static pages    |
| BrightData costs for high volume          | Batch requests; cache results in KV; limit posts/query |
| Gemini rate limits (free tier: 15 RPM)    | Queue image analysis; use paid tier for production     |
| Companies House name matching inaccuracy  | Fuzzy match with Levenshtein distance; manual confirm  |
| Anti-bot on review sites                  | Use BrightData's Web Unlocker as fallback              |
| Image analysis accuracy                   | Require multiple confirming signals; flag low confidence|
| GDPR / data protection                    | Only collect publicly available data; add data retention policy |
