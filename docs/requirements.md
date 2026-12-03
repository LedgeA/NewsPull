# NewsPull requirements

NewsPull is a personal technology news reader for use on a phone and a laptop. It collects English-language technology news from tracked social media sources, blogs, and news sites. The reader presents one evolving entry per story, with a concise explanation, links to the underlying coverage, and attributed opinions from tracked individuals. A separate Research feed highlights a short weekly selection of papers on tracked technology topics.

## App and interface

- Build the reader as a React progressive web app (PWA). Prioritize the desktop layout while keeping the interface usable on phones.
- Use cyan accents in both themes and graphite surfaces in dark mode. Provide a light and dark mode toggle.
- Provide a text-based reading interface.

## Sources and collection

- Use source access methods with no fees. Provide a way to manually add pages, people, and organizations on the supported platforms below.
- Refresh automatically at 12:00 a.m. every day and again at 11:59 p.m. every Saturday, in `Asia/Manila`. Provide a manual refresh button.
- Retrieve only posts and articles published from 12:00 a.m. on Sunday of the Manila calendar week containing the refresh cutoff through that cutoff. Use the scheduled time for automatic refreshes and the actual start time for manual refreshes. A delayed automatic refresh keeps its original collection window.
- The Sunday midnight refresh begins a new collection window. Accept that Saturday posts may be missed if they are published after the 11:59 p.m. cutoff or become available from a source after the final Saturday crawl.
- Collect English-language posts that report actual technology news. Skip idle conversation and news outside technology. Also collect opinion-only posts from tracked individuals when they concern a story NewsPull already covers, even when the posts add no new facts.
- Collect the full written text and original link for eligible posts and articles. Skip preview-only articles and image-only or video-only posts. When a post contains substantive written text and attached images or video, collect the text and link. Leave the media unprocessed.
- Use the stored source identity to recognize posts already collected and avoid creating duplicate source records. If a publisher revises a post at the same URL, keep only the latest collected version of that source. Update the story for an edit at the same URL only when the edit adds a new fact.

## Tracked news sources

| Source | Collection method |
| --- | --- |
| Cloudflare | Use the [blog RSS feed](https://blog.cloudflare.com/rss/) and [product changelog RSS feed](https://developers.cloudflare.com/changelog/rss/index.xml). |
| Vercel | Use the [shared blog and changelog Atom feed](https://vercel.com/atom) and the [Vercel Community Announcements RSS feed](https://community.vercel.com/c/announcements/27.rss). |
| Anthropic Engineering | Discover articles through the [Engineering index](https://www.anthropic.com/engineering) and fetch the linked article pages. |
| OpenAI News | Discover articles through the [News RSS feed](https://openai.com/news/rss.xml) and fetch the linked article pages for full text. |
| Anthropic | Follow the [Newsroom](https://www.anthropic.com/news) and [Research index](https://www.anthropic.com/research) and fetch the linked article pages. |
| Andrej Karpathy | Follow the [Bear Blog Atom feed](https://karpathy.bearblog.dev/feed/), [GitHub Pages blog feed](https://karpathy.github.io/feed.xml), [personal blog index](https://karpathy.ai/blog/), and [Medium RSS feed](https://karpathy.medium.com/feed). The Medium feed is an archive whose newest entry was published in November 2017. |
| ThePrimeagen | Discover episodes through [The Standup's podcast feed](https://thestanduppod.com/feed.xml) and collect eligible text from the publisher's linked transcripts. |
| AI Engineer | Discover talks and collect eligible written transcripts through the [public AI Engineer data service](https://ai.engineer/data). |
| Google DeepMind | Discover articles through the [DeepMind blog RSS feed](https://deepmind.google/blog/rss.xml) and follow the article links for full text. |

- Support public article indexes, RSS and Atom feeds, public Discourse feeds, written releases from explicitly selected public GitHub repositories, public Bluesky author feeds, and publisher-provided written transcripts. Use the [GitHub releases API](https://docs.github.com/en/rest/releases/releases#list-releases) and [Bluesky public API](https://bsky.network/docs/rate-limits/) for those platforms.
- When a feed contains only a preview or a link, collect the item only if its full written text is publicly accessible. For Medium, collect only items with full text in the public feed. Collect substantive, eligible text from publisher-provided transcripts without processing the recordings.
- Automated collection excludes Meta platforms, X, YouTube, LinkedIn, Discord, Twitch, Cloudflare TV, and email-only newsletters. Tibo and Low Level have no verified ongoing written author feed in the source list. A specific public GitHub repository can be added when it publishes eligible release notes.

## Research

- Give Research its own view in the reader, with a short weekly list of standalone papers on tracked technology topics and a detail view for each paper. Use the same Manila calendar and refresh schedule as news. Link entries to NewsPull stories when a paper directly relates to the development covered.
- Start with [arXiv category RSS feeds](https://info.arxiv.org/help/rss.html) for AI, machine learning, and computer vision, and the [OpenReview API](https://docs.openreview.net/how-to-guides/data-retrieval-and-modification/how-to-get-all-notes-for-submissions-reviews-rebuttals-etc) for accepted papers at selected venues, starting with ICLR. Use source access methods with no fees.
- Filter for relevant topics. Use rule-based ranking that favors direct relevance to a NewsPull story, verified venue acceptance, and inspectable code or data. A paper can appear without any related news coverage.
- Require an abstract and a link to a freely readable copy. Record the title, authors, date, abstract, identifiers, original source link, and venue when available. Label preprints, verified acceptances, and published papers according to their confirmed status.
- Keep one entry per paper. Match records across refreshes by DOI or arXiv ID, and merge preprint and published records when their relationship is verified.

## Story grouping and updates

- Group posts that cover the same event or development under one story headline and link to each collected source. Match the underlying event even when sources phrase their headlines differently.
- Prefer updating the original story, including across calendar weeks. Create a separate story linked to the original only when the new development is substantially different in scope.
- When a newly collected post belongs to an existing story, archive it, add its link, and refresh the story explanation using the available evidence. Revise the headline when the coverage changes how the story should be described. Add a **New source** tag and show the updated story in the current week's feed, including when the story originated in an earlier week.
- Organize stories into technology genres such as AI, Machine Learning, and Computer Vision. A story can belong to more than one genre. AI may introduce new genres within technology.

## Explanations, evidence, and opinions

- Write one concise explanation of what happened for each story. Check conflicting claims and potentially misleading reports against evidence from tracked sources before drafting. Base factual statements on what that evidence supports and flag material disagreements or claims that remain uncertain. Limit verification to monitored sources.
- A story can appear with a single source. Display a **Single source** label while that is the only source available.
- Include opinions from individuals in the tracked sources. NewsPull may quote their words, summarize their views, or do both. Attribute each opinion to the individual by name or account and link to the original post. Keep the individual's interpretation distinguishable from the factual account.

## Access, reading state, and retention

- Require sign-in with one allowlisted owner account on both phone and laptop.
- Let the reader manually mark a story as read or unread. Only that manual action changes its read status. Opening a story clears the **New source** tag. New coverage can add the tag again while preserving the existing read status.
- Retain full article text for seven days from its first retrieval. Restart that deadline when a normal crawl retrieves changed text at the same URL. An identical retrieval keeps the existing deadline. Discover articles within the existing Manila-week window. After the full text expires, keep the story, its explanation, retained opinion excerpts, and source links browsable and searchable. Keep enough source identity to recognize the post on a later crawl.

## AI use

Use AI for assisting with crawling, deciding whether a post reports actual news, grouping posts and deciding when a development warrants a separate linked story, checking claims and writing or updating story explanations, extracting individual opinions, and assigning or introducing genres. Additional AI functions require owner approval.

Use the Google Gemini API free tier. The table gives the per-model planning limits. Check the project's active limits before deployment. Google applies limits per project, and daily quotas reset at midnight Pacific time. [Google API rate limits](https://aistudio.google.com/docs/rate-limits)

| Model | Requests/min | Input tokens/min | Requests/day | Assigned work |
| --- | ---: | ---: | ---: | --- |
| Gemini Decision 1 (`gemini-decision-1`) | 200 | 50,000 | 10,000 | Screen incoming items as actual technology news, potential opinion coverage, or ineligible. When extraction needs help, identify candidate article or transcript text blocks from the crawler. Confirm that an item covers the same event as a clear candidate story when the supplied text supports the match. Return the decision and confidence. |
| Gemini Embedding 2 (`gemini-embedding-2`) | 100 | 30,000 | 1,000 | Embed short item and story descriptions. Reuse saved story embeddings so the application can shortlist candidate stories, including stories from previous weeks. |
| Gemma 4 31B (`gemma-4-31b-it`) | 30 | 16,000 | 14,400 | Resolve uncertain story matches, decide when to start a new story or separate linked story, and determine whether edits at the same URL add a new fact. Return the action, relevant story ID when applicable, and supporting evidence. Attach opinion-only posts only when they concern an existing story. |
| Gemini 3.5 Flash-Lite (`gemini-3.5-flash-lite`) | 15 | 250,000 | 500 | Check claims against collected sources and write one brief per changed story after grouping new coverage. Return the headline, explanation, source references, material disagreements or uncertainties, attributed opinions, and technology genres. |

- Share processing records across automatic and manual refreshes. Use source identity and a fingerprint of the written text to reuse completed work for unchanged items. Keep matching inputs short and pace each model by its request and input token limits.
- When a model reaches a limit, pause its queue and resume with the assigned model when capacity returns. Continue scheduled collection, preserve queued work across the Manila week boundary, and keep existing briefs visible while updates are pending.
- Use a representative week of tracked coverage to evaluate match and evidence accuracy, peak usage per model, and queue delays. Consider assigning a separate class of work to another model if the replay or later usage shows recurring delays.

## Hosting

- Run the reader, collector and editorial Workers on Cloudflare Free with Supabase Free Postgres for persistent data.
