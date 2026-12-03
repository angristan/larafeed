/*
 * Content for the local development seed (scripts/seed-local.ts).
 *
 * Everything here is fixed text. The generator (generate.ts) combines it
 * with a seeded pseudo-random generator, so the output only changes when
 * this file or the anchor time changes.
 *
 * Fabricated feeds live on *.example.test hosts. That TLD never resolves,
 * so a local refresh of these feeds fails instead of replacing their data.
 * Real feeds are subscribed but never refreshed, so the first local refresh
 * fetches their current entries.
 *
 * Placeholders in templates: {s} is the article subject, {S} the subject
 * with a capital first letter, {site} the feed's site URL.
 */

export type CategoryKey =
    | 'programming'
    | 'infrastructure'
    | 'science'
    | 'design'
    | 'reading';

export interface SeedCategory {
    readonly key: CategoryKey;
    readonly name: string;
}

export const CATEGORIES: readonly SeedCategory[] = [
    { key: 'programming', name: 'Programming' },
    { key: 'infrastructure', name: 'Infrastructure' },
    { key: 'science', name: 'Science' },
    { key: 'design', name: 'Design' },
    { key: 'reading', name: 'Long reads' },
];

/** Refresh failures a fabricated feed is stuck in at the anchor time. */
export type FailureKind =
    | 'forbidden'
    | 'rate-limited'
    | 'timeout'
    | 'invalid-xml'
    | 'server-error';

export type FeedScenario =
    | { readonly kind: 'healthy' }
    /** Every refresh in the last `hours` hours failed. */
    | {
          readonly kind: 'failing';
          readonly failure: FailureKind;
          readonly hours: number;
      }
    /** HTTP 404 or 410 for `hours` hours, long enough to be marked gone. */
    | {
          readonly kind: 'gone';
          readonly status: 404 | 410;
          readonly hours: number;
      }
    /** HTTP 404 for `hours` hours, and refresh found a new feed URL. */
    | {
          readonly kind: 'moved';
          readonly hours: number;
          readonly movedTo: string;
      }
    /** Subscribed a few minutes ago, never refreshed. */
    | { readonly kind: 'never' }
    /** A real public feed, never refreshed, due right away. */
    | { readonly kind: 'real' };

export type CodeLanguage =
    | 'rust'
    | 'typescript'
    | 'sql'
    | 'go'
    | 'shell'
    | 'yaml';

/**
 * How the developer reads a feed. Entries ingested before
 * `markedReadDaysAgo` days are read through the subscription watermark
 * (null: the feed was never marked as read). Later entries are read one by
 * one with probability `readShare`.
 */
export interface ReadingHabit {
    readonly markedReadDaysAgo: number | null;
    readonly readShare: number;
}

export interface SeedFeed {
    /** Stable key; also seeds this feed's random stream. */
    readonly slug: string;
    readonly name: string;
    readonly feedUrl: string;
    readonly siteUrl: string;
    readonly category: CategoryKey;
    readonly scenario: FeedScenario;
    readonly authors: readonly string[];
    readonly postsPerWeek: number;
    /** Article subjects, used in titles and bodies. */
    readonly subjects: readonly string[];
    readonly code?: CodeLanguage;
    /** Days between the subscription and the anchor. Default 88. */
    readonly subscribedDaysAgo?: number;
    readonly reading?: ReadingHabit;
    readonly customName?: string;
    /** Subscription filter: hide entries whose title matches. */
    readonly excludeTitle?: readonly string[];
    /** Extra titles that the filter above hides. */
    readonly filteredTitles?: readonly string[];
    /** The server sends an ETag, so unchanged refreshes answer 304. */
    readonly etag?: boolean;
}

const site = (host: string) => `https://${host}.example.test`;

const fabricated = (
    feed: Omit<SeedFeed, 'feedUrl' | 'siteUrl'> & {
        readonly host: string;
        readonly feedPath?: string;
    },
): SeedFeed => {
    const { host, feedPath, ...rest } = feed;
    return {
        ...rest,
        siteUrl: `${site(host)}/`,
        feedUrl: `${site(host)}${feedPath ?? '/feed.xml'}`,
    };
};

const healthy: FeedScenario = { kind: 'healthy' };

const real = (
    feed: Pick<SeedFeed, 'slug' | 'name' | 'category' | 'feedUrl' | 'siteUrl'>,
): SeedFeed => ({
    ...feed,
    scenario: { kind: 'real' },
    authors: [],
    postsPerWeek: 0,
    subjects: [],
});

export const FEEDS: readonly SeedFeed[] = [
    // Programming
    fabricated({
        slug: 'borrowed-time',
        name: 'Borrowed Time',
        host: 'borrowedtime',
        category: 'programming',
        scenario: healthy,
        authors: ['Maja Lindqvist'],
        postsPerWeek: 2.5,
        code: 'rust',
        etag: true,
        reading: { markedReadDaysAgo: 22, readShare: 0.38 },
        subjects: [
            'lifetimes in async code',
            'error handling with thiserror',
            'zero-copy parsing',
            'trait objects',
            'the borrow checker',
            'cargo workspaces',
            'unsafe blocks',
        ],
    }),
    fabricated({
        slug: 'typed-pipelines',
        name: 'Typed Pipelines',
        host: 'typedpipelines',
        category: 'programming',
        scenario: healthy,
        authors: ['Priya Raman', 'Tomás Herrera'],
        postsPerWeek: 3.8,
        code: 'typescript',
        etag: true,
        customName: 'TS Pipelines',
        reading: { markedReadDaysAgo: 11, readShare: 0.26 },
        subjects: [
            'discriminated unions',
            'branded types',
            'schema validation at the edge',
            'strict null checks',
            'generic constraints',
            'type-level tests',
            'module resolution',
        ],
    }),
    fabricated({
        slug: 'query-planner',
        name: 'The Query Planner',
        host: 'queryplanner',
        category: 'programming',
        scenario: healthy,
        authors: ['Henrik Aalto'],
        postsPerWeek: 5,
        code: 'sql',
        etag: true,
        reading: { markedReadDaysAgo: 37, readShare: 0.34 },
        subjects: [
            'SQLite in production',
            'partial indexes',
            'covering indexes',
            'write-ahead logging',
            'query plans',
            'full-text search with FTS5',
            'connection pooling',
            'keyset pagination',
        ],
    }),
    fabricated({
        slug: 'gopher-field-notes',
        name: 'Gopher Field Notes',
        host: 'gophernotes',
        category: 'programming',
        scenario: { kind: 'failing', failure: 'forbidden', hours: 130 },
        authors: ['Daniel Okafor'],
        postsPerWeek: 1.9,
        code: 'go',
        reading: { markedReadDaysAgo: 60, readShare: 0.45 },
        subjects: [
            'context cancellation',
            'goroutine leaks',
            'structured logging with slog',
            'table-driven tests',
            'generics in Go',
            'the race detector',
        ],
    }),
    fabricated({
        slug: 'small-diffs',
        name: 'Small Diffs',
        host: 'smalldiffs',
        category: 'programming',
        scenario: healthy,
        authors: ['Léa Fontaine'],
        postsPerWeek: 1.2,
        code: 'shell',
        reading: { markedReadDaysAgo: null, readShare: 0.7 },
        subjects: [
            'code review',
            'stacked pull requests',
            'commit messages',
            'feature flags',
            'refactoring legacy code',
            'pair programming',
        ],
    }),
    fabricated({
        slug: 'flaky-tests',
        name: 'Flaky Tests Weekly',
        host: 'flakytests',
        feedPath: '/rss',
        category: 'programming',
        scenario: { kind: 'failing', failure: 'invalid-xml', hours: 210 },
        authors: ['Sam Whitfield'],
        postsPerWeek: 1.2,
        code: 'typescript',
        reading: { markedReadDaysAgo: 44, readShare: 0.22 },
        subjects: [
            'flaky tests',
            'test isolation',
            'snapshot testing',
            'property-based testing',
            'test fixtures',
        ],
    }),

    // Infrastructure
    fabricated({
        slug: 'pager-notes',
        name: 'Pager Notes',
        host: 'pagernotes',
        category: 'infrastructure',
        scenario: healthy,
        authors: ['Ines Moreau'],
        postsPerWeek: 2.5,
        code: 'yaml',
        etag: true,
        reading: { markedReadDaysAgo: 15, readShare: 0.38 },
        subjects: [
            'error budgets',
            'on-call handoffs',
            'alert fatigue',
            'runbooks',
            'incident reviews',
            'service level objectives',
        ],
    }),
    fabricated({
        slug: 'edge-cases',
        name: 'Edge Cases',
        host: 'edgecases',
        category: 'infrastructure',
        scenario: healthy,
        authors: ['Ravi Shankar', 'Olga Petrova'],
        postsPerWeek: 3.8,
        code: 'typescript',
        etag: true,
        reading: { markedReadDaysAgo: 7, readShare: 0.19 },
        subjects: [
            'HTTP caching',
            'cache invalidation',
            'request coalescing',
            'durable queues',
            'cold starts',
            'rate limiting',
            'edge databases',
        ],
    }),
    fabricated({
        slug: 'packet-trace',
        name: 'Packet Trace',
        host: 'packettrace',
        category: 'infrastructure',
        scenario: { kind: 'failing', failure: 'timeout', hours: 30 },
        authors: ['Mikael Berg'],
        postsPerWeek: 1.2,
        code: 'shell',
        reading: { markedReadDaysAgo: 31, readShare: 0.38 },
        subjects: [
            'TCP slow start',
            'DNS resolution',
            'MTU problems',
            'BGP route leaks',
            'TLS handshakes',
        ],
    }),
    fabricated({
        slug: 'cluster-weather',
        name: 'Cluster Weather',
        host: 'clusterweather',
        category: 'infrastructure',
        scenario: { kind: 'failing', failure: 'rate-limited', hours: 9 },
        authors: ['Fatima Zahra'],
        postsPerWeek: 3.1,
        code: 'yaml',
        reading: { markedReadDaysAgo: 18, readShare: 0.22 },
        subjects: [
            'pod autoscaling',
            'resource limits',
            'rolling deployments',
            'node pools',
            'readiness probes',
            'cluster upgrades',
        ],
    }),
    fabricated({
        slug: 'backup-tuesday',
        name: 'Backup Tuesday',
        host: 'backuptuesday',
        category: 'infrastructure',
        scenario: { kind: 'failing', failure: 'server-error', hours: 14 },
        authors: ['Grace Kimani'],
        postsPerWeek: 1.2,
        code: 'shell',
        reading: { markedReadDaysAgo: 57, readShare: 0.3 },
        subjects: [
            'restore drills',
            'point-in-time recovery',
            'object storage lifecycles',
            'backup encryption',
            'retention policies',
        ],
    }),
    fabricated({
        slug: 'status-page',
        name: 'The Status Page',
        host: 'thestatuspage',
        category: 'infrastructure',
        scenario: healthy,
        authors: ['Jonas Weber'],
        postsPerWeek: 1.9,
        code: 'yaml',
        reading: { markedReadDaysAgo: null, readShare: 0.55 },
        subjects: [
            'database failovers',
            'certificate renewals',
            'configuration pushes',
            'queue backlogs',
            'DNS changes',
            'disk space alerts',
        ],
    }),

    // Science
    fabricated({
        slug: 'orbital-notes',
        name: 'Orbital Notes',
        host: 'orbitalnotes',
        category: 'science',
        scenario: healthy,
        authors: ['Chiara Rossi'],
        postsPerWeek: 2.5,
        etag: true,
        reading: { markedReadDaysAgo: 26, readShare: 0.3 },
        subjects: [
            'low Earth orbit debris',
            'gravity assists',
            'reusable boosters',
            'exoplanet transits',
            'solar sails',
            'lunar water ice',
        ],
    }),
    fabricated({
        slug: 'tidepool-journal',
        name: 'Tidepool Journal',
        host: 'tidepooljournal',
        category: 'science',
        scenario: healthy,
        authors: ['Aroha Ngata', 'Ben Carver'],
        postsPerWeek: 1.9,
        reading: { markedReadDaysAgo: null, readShare: 0.35 },
        subjects: [
            'kelp forest recovery',
            'sea star wasting disease',
            'ocean acidification',
            'intertidal surveys',
            'citizen science counts',
        ],
    }),
    fabricated({
        slug: 'climate-data-desk',
        name: 'Climate Data Desk',
        host: 'climatedatadesk',
        category: 'science',
        scenario: healthy,
        authors: ['Erik Sørensen'],
        postsPerWeek: 3.1,
        etag: true,
        reading: { markedReadDaysAgo: 33, readShare: 0.22 },
        subjects: [
            'marine heatwaves',
            'Arctic sea ice extent',
            'urban heat islands',
            'river discharge records',
            'wildfire smoke forecasts',
            'grid carbon intensity',
        ],
    }),
    fabricated({
        slug: 'lab-bench',
        name: 'Lab Bench Diaries',
        host: 'labbench',
        category: 'science',
        scenario: { kind: 'gone', status: 410, hours: 24 * 21 },
        authors: ['Nadia Haddad'],
        postsPerWeek: 1.2,
        reading: { markedReadDaysAgo: 60, readShare: 0.38 },
        subjects: [
            'pipette calibration',
            'reproducible protocols',
            'lab notebooks',
            'cell culture contamination',
        ],
    }),
    fabricated({
        slug: 'night-sky',
        name: 'Night Sky Almanac',
        host: 'nightsky',
        category: 'science',
        scenario: {
            kind: 'moved',
            hours: 80,
            movedTo: 'https://nightsky.example.test/atom.xml',
        },
        authors: ['Oskar Nilsson'],
        postsPerWeek: 1.2,
        reading: { markedReadDaysAgo: 15, readShare: 0.38 },
        subjects: [
            'meteor showers',
            'planetary conjunctions',
            'light pollution',
            'variable stars',
            'the zodiacal light',
        ],
    }),

    // Design
    fabricated({
        slug: 'interface-matters',
        name: 'Interface Matters',
        host: 'interfacematters',
        category: 'design',
        scenario: healthy,
        authors: ['Yuki Tanaka'],
        postsPerWeek: 2.5,
        etag: true,
        reading: { markedReadDaysAgo: 18, readShare: 0.34 },
        subjects: [
            'empty states',
            'keyboard shortcuts',
            'loading skeletons',
            'error messages',
            'dense tables',
            'undo instead of confirmation',
        ],
    }),
    fabricated({
        slug: 'type-and-grid',
        name: 'Type & Grid',
        host: 'typeandgrid',
        category: 'design',
        scenario: healthy,
        authors: ['Margot Lefèvre'],
        postsPerWeek: 1.2,
        subscribedDaysAgo: 31,
        reading: { markedReadDaysAgo: 20, readShare: 0.38 },
        subjects: [
            'variable fonts',
            'line length',
            'vertical rhythm',
            'type scales',
            'tabular numbers',
        ],
    }),
    fabricated({
        slug: 'accessible-by-default',
        name: 'Accessible by Default',
        host: 'accessiblebydefault',
        category: 'design',
        scenario: healthy,
        authors: ['Rosa Delgado'],
        postsPerWeek: 1.9,
        subscribedDaysAgo: 31,
        reading: { markedReadDaysAgo: null, readShare: 0.6 },
        subjects: [
            'focus order',
            'color contrast',
            'screen reader announcements',
            'reduced motion',
            'form labels',
        ],
    }),
    fabricated({
        slug: 'pixel-archaeology',
        name: 'Pixel Archaeology',
        host: 'pixelarchaeology',
        category: 'design',
        scenario: { kind: 'never' },
        authors: ['Felix Braun'],
        postsPerWeek: 1.2,
        subjects: ['early web layouts'],
    }),
    fabricated({
        slug: 'product-craft',
        name: 'Product Craft',
        host: 'productcraft',
        category: 'design',
        scenario: healthy,
        authors: ['Hannah Brooks', 'Diego Morales'],
        postsPerWeek: 2.5,
        etag: true,
        reading: { markedReadDaysAgo: 22, readShare: 0.22 },
        excludeTitle: ['Sponsored'],
        filteredTitles: [
            'Sponsored: Ship faster with our roadmap tool',
            'Sponsored: The analytics suite for growing teams',
            'Sponsored: Try our new prototyping plugin',
        ],
        subjects: [
            'onboarding flows',
            'pricing pages',
            'release notes',
            'user interviews',
            'saying no to features',
            'settings pages',
        ],
    }),

    // Long reads
    fabricated({
        slug: 'slow-sunday',
        name: 'Slow Sunday',
        host: 'slowsunday',
        category: 'reading',
        scenario: healthy,
        authors: ['Clara Novak'],
        postsPerWeek: 1.2,
        reading: { markedReadDaysAgo: null, readShare: 0.45 },
        subjects: [
            'walking to work',
            'keeping a paper notebook',
            'repairing old furniture',
            'cooking for one',
            'learning a second language late',
        ],
    }),
    fabricated({
        slug: 'marginalia',
        name: 'Marginalia Review',
        host: 'marginaliareview',
        category: 'reading',
        scenario: healthy,
        authors: ['Thomas Achterberg', 'Imani Cole'],
        postsPerWeek: 1.9,
        etag: true,
        reading: { markedReadDaysAgo: 60, readShare: 0.26 },
        subjects: [
            'short story collections',
            'translated fiction',
            'library sales',
            'reading in public',
            'books about maps',
        ],
    }),
    fabricated({
        slug: 'long-commute',
        name: 'The Long Commute',
        host: 'longcommute',
        category: 'reading',
        scenario: healthy,
        authors: ['Mateo Varga'],
        postsPerWeek: 1,
        subscribedDaysAgo: 31,
        reading: { markedReadDaysAgo: 18, readShare: 0.45 },
        subjects: [
            'night trains',
            'audiobooks',
            'cycling in winter',
            'station architecture',
        ],
    }),

    // Real public feeds. Each URL answered 200 with a feed body when it was
    // added. Most of them ship full articles, and the ones after Joel on
    // Software ship inline images. The seed adds no entries for them: the
    // local refresh fetches them.
    real({
        slug: 'simon-willison',
        category: 'programming',
        name: "Simon Willison's Weblog",
        feedUrl: 'https://simonwillison.net/atom/everything/',
        siteUrl: 'https://simonwillison.net/',
    }),
    real({
        slug: 'julia-evans',
        category: 'programming',
        name: 'Julia Evans',
        feedUrl: 'https://jvns.ca/atom.xml',
        siteUrl: 'https://jvns.ca/',
    }),
    real({
        slug: 'dan-luu',
        category: 'programming',
        name: 'Dan Luu',
        feedUrl: 'https://danluu.com/atom.xml',
        siteUrl: 'https://danluu.com/',
    }),
    real({
        slug: 'martin-fowler',
        category: 'programming',
        name: 'Martin Fowler',
        feedUrl: 'https://martinfowler.com/feed.atom',
        siteUrl: 'https://martinfowler.com/',
    }),
    real({
        slug: 'old-new-thing',
        category: 'programming',
        name: 'The Old New Thing',
        feedUrl: 'https://devblogs.microsoft.com/oldnewthing/feed',
        siteUrl: 'https://devblogs.microsoft.com/oldnewthing/',
    }),
    real({
        slug: 'go-blog',
        category: 'programming',
        name: 'The Go Blog',
        feedUrl: 'https://go.dev/blog/feed.atom',
        siteUrl: 'https://go.dev/blog/',
    }),
    real({
        slug: 'rust-blog',
        category: 'programming',
        name: 'Rust Blog',
        feedUrl: 'https://blog.rust-lang.org/feed.xml',
        siteUrl: 'https://blog.rust-lang.org/',
    }),
    real({
        slug: 'stanislas-blog',
        category: 'infrastructure',
        name: "Stan's blog",
        feedUrl: 'https://stanislas.blog/feed.xml',
        siteUrl: 'https://stanislas.blog/',
    }),
    real({
        slug: 'fly-blog',
        category: 'infrastructure',
        name: 'The Fly Blog',
        feedUrl: 'https://fly.io/blog/feed.xml',
        siteUrl: 'https://fly.io/blog/',
    }),
    real({
        slug: 'brendan-gregg',
        category: 'infrastructure',
        name: "Brendan Gregg's Blog",
        feedUrl: 'https://www.brendangregg.com/blog/rss.xml',
        siteUrl: 'https://www.brendangregg.com/blog/',
    }),
    real({
        slug: 'krebs-on-security',
        category: 'infrastructure',
        name: 'Krebs on Security',
        feedUrl: 'https://krebsonsecurity.com/feed/',
        siteUrl: 'https://krebsonsecurity.com/',
    }),
    real({
        slug: 'what-if',
        category: 'science',
        name: 'what if?',
        feedUrl: 'https://what-if.xkcd.com/feed.atom',
        siteUrl: 'https://what-if.xkcd.com/',
    }),
    real({
        slug: 'ars-technica',
        category: 'science',
        name: 'Ars Technica',
        feedUrl: 'https://feeds.arstechnica.com/arstechnica/index',
        siteUrl: 'https://arstechnica.com/',
    }),
    real({
        slug: 'smashing-magazine',
        category: 'design',
        name: 'Smashing Magazine',
        feedUrl: 'https://www.smashingmagazine.com/feed/',
        siteUrl: 'https://www.smashingmagazine.com/',
    }),
    real({
        slug: 'a-list-apart',
        category: 'design',
        name: 'A List Apart',
        feedUrl: 'https://alistapart.com/main/feed/',
        siteUrl: 'https://alistapart.com/',
    }),
    real({
        slug: 'joel-on-software',
        category: 'reading',
        name: 'Joel on Software',
        feedUrl: 'https://www.joelonsoftware.com/feed/',
        siteUrl: 'https://www.joelonsoftware.com/',
    }),
    real({
        slug: 'raspberry-pi',
        category: 'infrastructure',
        name: 'Raspberry Pi News',
        feedUrl: 'https://www.raspberrypi.com/news/feed/',
        siteUrl: 'https://www.raspberrypi.com/news/',
    }),
    real({
        slug: 'hackaday',
        category: 'science',
        name: 'Hackaday',
        feedUrl: 'https://hackaday.com/blog/feed/',
        siteUrl: 'https://hackaday.com/',
    }),
    real({
        slug: 'xkcd',
        category: 'science',
        name: 'xkcd',
        feedUrl: 'https://xkcd.com/atom.xml',
        siteUrl: 'https://xkcd.com/',
    }),
    real({
        slug: 'low-tech-magazine',
        category: 'science',
        name: 'Low←Tech Magazine',
        feedUrl: 'https://solar.lowtechmagazine.com/posts/index.xml',
        siteUrl: 'https://solar.lowtechmagazine.com/',
    }),
    real({
        slug: 'colossal',
        category: 'design',
        name: 'Colossal',
        feedUrl: 'https://www.thisiscolossal.com/feed/',
        siteUrl: 'https://www.thisiscolossal.com/',
    }),
    real({
        slug: 'the-marginalian',
        category: 'reading',
        name: 'The Marginalian',
        feedUrl: 'https://www.themarginalian.org/feed/',
        siteUrl: 'https://www.themarginalian.org/',
    }),
    real({
        slug: 'austin-kleon',
        category: 'reading',
        name: 'Austin Kleon',
        feedUrl: 'https://austinkleon.com/feed/',
        siteUrl: 'https://austinkleon.com/',
    }),
];

export interface ArticleStyle {
    readonly titles: readonly string[];
    readonly intros: readonly string[];
    readonly headings: readonly string[];
    readonly paragraphs: readonly string[];
    readonly listIntros: readonly string[];
    readonly listItems: readonly string[];
    readonly quotes: readonly string[];
    readonly closings: readonly string[];
}

const techClosings = [
    'Older notes on this are in the <a href="{site}archive">archive</a>. Corrections are welcome by email.',
    'I keep a running list of related links on the <a href="{site}links">links page</a>.',
    'The <a href="{site}about">about page</a> explains how these posts are written and reviewed.',
    'If you try this, I would like to hear how it went. The <a href="{site}contact">contact page</a> has my address.',
];

const techStyle = (extraTitles: readonly string[]): ArticleStyle => ({
    titles: [
        'Notes on {s}',
        'What I got wrong about {s}',
        'A practical guide to {s}',
        '{S} in production: a field report',
        'Debugging {s}, one log line at a time',
        'Why {s} can be harder than it looks',
        'Measuring {s} before optimizing it',
        'Five small lessons from {s}',
        'Revisiting {s} after a year',
        'How we simplified {s}',
        'The boring parts of {s}',
        'Questions to ask before changing {s}',
        ...extraTitles,
    ],
    intros: [
        'I spent most of last week looking at {s}. This post collects what I found, what surprised me, and what I would do differently next time.',
        'A reader asked me about {s} after the last post. The short answer did not fit in an email, so here is the long one.',
        'Every team I have worked with has an opinion about {s}. Most of those opinions come from one bad incident. This is an attempt to look at the topic with fresh eyes.',
        'We changed how we handle {s} three months ago. Enough time has passed to say whether it was worth it.',
        'This started as a small cleanup and turned into a week of reading code, docs, and old issue threads about {s}.',
    ],
    headings: [
        'Background',
        'What we measured',
        'The first attempt',
        'What changed',
        'Trade-offs',
        'What I would do next',
        'Open questions',
        'A smaller example',
    ],
    paragraphs: [
        'The documentation describes {s} in two sentences. In practice there are a dozen edge cases, and most of them only show up under load or after a deploy.',
        'Our first measurement was wrong. We timed the happy path on a warm machine, which told us nothing about the slow requests users actually saw.',
        'The fix was not clever. We removed a layer of indirection, wrote down the invariant we relied on, and added a test that fails loudly when someone breaks it.',
        'It is tempting to treat {s} as a configuration problem. It is mostly a design problem: the configuration only decides how the design fails.',
        'Nothing here is new. The same advice appears in papers from the nineties. What changed is that the tools now make the right thing cheap enough to do by default.',
        'Two things made the difference: a dashboard that showed the slowest one percent of requests, and a habit of reading it every Monday.',
        'There is a cost. The new version is a little slower in the common case, and it needs one more step in the release checklist. We decided that was acceptable.',
        'If you only take one thing from this post: write the failure mode down before you write the code. It is much easier to design around a failure you have named.',
    ],
    listIntros: [
        'The checklist we use now:',
        'What helped, roughly in order of impact:',
        'Things I would check first:',
    ],
    listItems: [
        'Reproduce the problem on a single machine before touching production.',
        'Log the inputs, not only the error.',
        'Keep the old code path behind a flag for one release.',
        'Write the rollback steps before the rollout steps.',
        'Measure the slowest requests, not the average.',
        'Delete the workaround once the real fix ships.',
        'Ask who gets paged if this breaks at night.',
        'Read the changelog of every dependency you upgrade.',
    ],
    quotes: [
        'Make it work, make it right, make it fast, in that order.',
        'The most reliable component is the one you did not add.',
        'If it hurts, do it more often.',
    ],
    closings: techClosings,
});

export const STYLES: Readonly<Record<CategoryKey, ArticleStyle>> = {
    programming: techStyle([
        'Refactoring {s} without breaking the build',
        'A minimal example of {s}',
    ]),
    infrastructure: techStyle([
        'Postmortem: {s}',
        'Running {s} on a small budget',
    ]),
    science: {
        titles: [
            'What the new data says about {s}',
            'A closer look at {s}',
            'Field notes: {s}',
            'Why {s} may matter more than it seems',
            'Three open questions about {s}',
            'Reading the latest paper on {s}',
            '{S}, explained with one chart',
            'Measuring {s} with cheap instruments',
            'A short history of {s}',
            'What we still do not know about {s}',
            'A beginner’s guide to {s}',
            'Ten years of {s}',
        ],
        intros: [
            'A new dataset on {s} came out this month. Here is what it shows, and what it does not.',
            'Most coverage of {s} skips the uncertainty. This post tries to keep it in.',
            'I went out three times this season to look at {s} myself. These are my notes, cleaned up a little.',
            'A colleague asked why {s} gets so much attention. It is a fair question, and the answer is more interesting than I expected.',
        ],
        headings: [
            'The data',
            'Methods',
            'What stands out',
            'Caveats',
            'Why it matters',
            'Further reading',
        ],
        paragraphs: [
            'The headline number is striking, but the error bars are wide. Two of the five stations reported gaps during the winter months.',
            'Earlier studies used a different baseline, so comparing them directly overstates the change. Adjusting for that still leaves a clear trend.',
            'The instruments are cheap and easy to deploy. That is exactly why the calibration step matters so much.',
            'Volunteers collected most of the observations. Their counts agree well with the professional surveys where the two overlap.',
            'There is a seasonal pattern on top of the long-term change. Ignoring it makes a single year look far better or worse than it is.',
            'None of this is settled. The authors are careful to say so, and the press release is not.',
        ],
        listIntros: [
            'What the paper reports:',
            'Where the uncertainty comes from:',
            'What I would like to see next:',
        ],
        listItems: [
            'A longer baseline, ideally twenty years or more.',
            'Raw data published next to the summary figures.',
            'Independent replication at a second site.',
            'Clear notes on instrument changes over time.',
            'Measurements across the whole season, not only summer.',
            'Comparison with satellite observations.',
        ],
        quotes: [
            'The absence of evidence is not evidence of absence, but it is a reason to keep looking.',
            'Measure what is measurable, and make measurable what is not.',
            'Every dataset is a record of the people who collected it.',
        ],
        closings: [
            'The full dataset and my notebook are linked from the <a href="{site}data">data page</a>.',
            'Earlier posts in this series are in the <a href="{site}archive">archive</a>.',
            'If you spot an error, the <a href="{site}contact">contact page</a> has my address.',
        ],
    },
    design: {
        titles: [
            'Designing for {s}',
            'Notes from a critique: {s}',
            'Small details in {s}',
            'When {s} can get in the way',
            'A checklist for {s}',
            'Rethinking {s}',
            'What users taught us about {s}',
            '{S} without the jargon',
            'Prototyping {s} in an afternoon',
            'The hidden cost of {s}',
            'Getting {s} right on mobile',
            'Five good examples of {s}',
        ],
        intros: [
            'We redesigned {s} this quarter. The final version is simpler than any of our early sketches.',
            'I keep a folder of screenshots about {s}. This post walks through the ones I come back to most.',
            'Five user interviews in a row mentioned {s} without being asked. That was enough to put it on the roadmap.',
            'There is a lot of advice about {s}. Most of it is good, and some of it contradicts the rest.',
        ],
        headings: [
            'The problem',
            'What we tried',
            'What users did',
            'The details',
            'What we shipped',
            'Lessons',
        ],
        paragraphs: [
            'The first prototype looked clean in the design file and confused everyone who used it. The labels made sense only if you already knew the answer.',
            'We cut the number of options in half. Nobody asked for the removed ones back, which tells you how often they were used.',
            'Small spacing changes did more than the new color palette. Grouping related controls made the screen feel calmer without removing anything.',
            'Keyboard users found the problem first. Fixing it for them fixed it for everyone else too.',
            'We wrote the copy before the layout. It forced us to decide what the screen was for.',
            'The final version is boring in a good way. It looks like the rest of the product, and that is the point.',
        ],
        listIntros: [
            'Our review checklist:',
            'What changed between versions:',
            'Questions we ask in every critique:',
        ],
        listItems: [
            'Can someone finish the task without reading the help text?',
            'Does the screen work at 200% zoom?',
            'Is the primary action obvious on a small screen?',
            'What happens when the list is empty, or very long?',
            'Does every icon have a text label nearby?',
            'Can the action be undone?',
        ],
        quotes: [
            'Good design is as little design as possible.',
            'The details are not the details. They make the design.',
            'Users do not read, they scan.',
        ],
        closings: [
            'The before-and-after screenshots are on the <a href="{site}gallery">gallery page</a>.',
            'More case studies are in the <a href="{site}archive">archive</a>.',
            'I answer questions about these posts on the <a href="{site}contact">contact page</a>.',
        ],
    },
    reading: {
        titles: [
            'On {s}',
            'Notes on {s}',
            'A week of {s}',
            'In praise of {s}',
            'What {s} taught me',
            'Rereading my notes on {s}',
            'The quiet pleasure of {s}',
            'Against hurrying {s}',
            'Letters about {s}',
            'Small notes on {s}',
            'A year of {s}',
            'Coming back to {s}',
        ],
        intros: [
            'I promised myself a slower month, and {s} turned out to be the easiest way to keep that promise.',
            'This post has been sitting in my drafts since spring. It is about {s}, and about why I kept putting it off.',
            'Several readers wrote back after the last letter about {s}. Some of their replies are quoted here with permission.',
            'There is no practical lesson in this post about {s}. It is mostly a record of a few good afternoons.',
        ],
        headings: [
            'Starting out',
            'The middle part',
            'What stayed with me',
            'A digression',
            'Coming back',
        ],
        paragraphs: [
            'The first week was awkward. I kept checking the time and planning the next thing instead of paying attention to this one.',
            'By the third week it had become a habit, which is a different thing from a pleasure, but not a worse one.',
            'Most of what I remember is small: the light on a Tuesday morning, a conversation with a stranger, a sentence I copied out twice.',
            'I do not think this scales, and I do not think it needs to. Some things are worth doing because they are slow.',
            'A friend pointed out that I had written about this before, nearly ten years ago. My old notes were more certain and less interesting.',
            'If there is a conclusion, it is that attention is the scarce part. Everything else can be found again.',
        ],
        listIntros: [
            'A few things I found along the way:',
            'What I would tell myself a year ago:',
        ],
        listItems: [
            'Start smaller than feels reasonable.',
            'Keep notes, but do not reread them too soon.',
            'Leave room for the afternoon to go somewhere else.',
            'Tell one friend, so you cannot quietly give up.',
            'Expect the second month to be harder than the first.',
        ],
        quotes: [
            'The days are long but the years are short.',
            'We read to know we are not alone.',
            'Not all those who wander are lost.',
        ],
        closings: [
            'Previous letters are in the <a href="{site}archive">archive</a>. Replies go to the address on the <a href="{site}about">about page</a>.',
            'If you enjoyed this, the <a href="{site}reading-list">reading list</a> has more.',
        ],
    },
};

/** Code blocks shown in technical articles. */
export const CODE_SNIPPETS: Readonly<Record<CodeLanguage, readonly string[]>> =
    {
        rust: [
            `fn parse_header(input: &[u8]) -> Result<Header<'_>, ParseError> {
    let (name, rest) = split_once(input, b':').ok_or(ParseError::MissingColon)?;
    Ok(Header { name, value: trim(rest) })
}`,
            `async fn fetch_all(urls: Vec<Url>) -> Vec<Result<Response, Error>> {
    let client = Client::new();
    join_all(urls.into_iter().map(|url| client.get(url).send())).await
}`,
            `#[derive(Debug, thiserror::Error)]
enum SyncError {
    #[error("feed returned HTTP {0}")]
    Http(u16),
    #[error("could not parse feed")]
    Parse(#[from] quick_xml::Error),
}`,
        ],
        typescript: [
            `type Result<T, E> =
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly error: E };

const parseId = (input: string): Result<number, 'invalid'> => {
    const id = Number(input);
    return Number.isSafeInteger(id) && id > 0
        ? { ok: true, value: id }
        : { ok: false, error: 'invalid' };
};`,
            `export const retry = async <T>(task: () => Promise<T>, attempts = 3): Promise<T> => {
    for (let attempt = 1; ; attempt += 1) {
        try {
            return await task();
        } catch (error) {
            if (attempt === attempts) throw error;
            await sleep(2 ** attempt * 100);
        }
    }
};`,
            `test('keeps the newest entry first', () => {
    const sorted = sortEntries([older, newer]);
    expect(sorted.map((entry) => entry.id)).toEqual([newer.id, older.id]);
});`,
        ],
        sql: [
            `CREATE INDEX entries_unread
    ON entries(feed_id, published_at DESC)
    WHERE read_at IS NULL;`,
            `SELECT feed_id, COUNT(*) AS unread
FROM entries
WHERE read_at IS NULL
GROUP BY feed_id
ORDER BY unread DESC
LIMIT 10;`,
            `EXPLAIN QUERY PLAN
SELECT id, title FROM entries
WHERE feed_id = ? AND (published_at, id) < (?, ?)
ORDER BY published_at DESC, id DESC
LIMIT 50;`,
        ],
        go: [
            `func fetch(ctx context.Context, url string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	return io.ReadAll(resp.Body)
}`,
            `logger.Info("refresh finished",
	slog.String("feed", feed.URL),
	slog.Int("entries", len(entries)),
	slog.Duration("took", time.Since(start)),
)`,
        ],
        shell: [
            `git log --oneline --since="2 weeks ago" -- src/ | wc -l`,
            `dig +short example.test
curl -sS -o /dev/null -w '%{http_code} %{time_total}\\n' https://example.test/feed.xml`,
            `restic snapshots --latest 3
restic restore latest --target /tmp/restore-check --include /etc`,
        ],
        yaml: [
            `alert: HighErrorRate
expr: sum(rate(http_requests_total{status=~"5.."}[5m]))
  / sum(rate(http_requests_total[5m])) > 0.02
for: 10m
labels:
  severity: page`,
            `resources:
  requests:
    cpu: 250m
    memory: 256Mi
  limits:
    memory: 512Mi`,
        ],
    };

export interface SeedAppToken {
    readonly name: string;
    readonly scopes: readonly ('google-reader' | 'fever')[];
    readonly createdDaysAgo: number;
    /** Null: never used. */
    readonly lastUsedHoursAgo: number | null;
}

export const APP_TOKENS: readonly SeedAppToken[] = [
    {
        name: 'Reeder on iPhone',
        scopes: ['google-reader', 'fever'],
        createdDaysAgo: 41,
        lastUsedHoursAgo: 2,
    },
    {
        name: 'NetNewsWire on the laptop',
        scopes: ['google-reader'],
        createdDaysAgo: 9,
        lastUsedHoursAgo: null,
    },
];

/** One connected MCP client, as the consent page would record it. */
export const MCP_CLIENT = {
    grantId: 'seed-claude-desktop',
    clientName: 'Claude',
    clientDomain: 'claude.ai',
    scopes: ['mcp:read', 'mcp:write'],
    connectedDaysAgo: 12,
} as const;

/**
 * A finished OPML import from 31 days ago. Feeds subscribed 31 days ago
 * succeeded, feeds already followed were skipped, and two items failed.
 */
export const OPML_IMPORT = {
    sourceFilename: 'subscriptions-from-old-reader.opml',
    daysAgo: 31,
    /** Already-followed feeds listed in the file, by slug. */
    skippedSlugs: [
        'query-planner',
        'pager-notes',
        'orbital-notes',
        'interface-matters',
        'slow-sunday',
        'edge-cases',
    ],
    failures: [
        {
            title: 'Old Dev Diary',
            feedUrl: 'https://olddevdiary.example.test/rss.xml',
            siteUrl: 'https://olddevdiary.example.test/',
            category: 'Programming',
            errorClass: 'FeedHttpError',
            errorMessage: 'Feed returned HTTP 404',
        },
        {
            title: 'Weekly Design Letter',
            feedUrl: 'https://designletter.example.test/feed',
            siteUrl: 'https://designletter.example.test/',
            category: 'Design',
            errorClass: 'FeedParseError',
            errorMessage:
                'Feed URL returned a web page instead of a feed. The site may block automated readers, or the feed may have moved.',
        },
    ],
} as const;
