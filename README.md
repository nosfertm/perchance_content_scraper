# Perchance Character Scraper  

This is a web scraper that collects characters shared in the comment section of **Perchance** to populate our [public gallery](https://nosfertm.github.io/perchance-character-database/acc-characters.html).  

## ✨ How It Works  

- The scraper scans Perchance's comment sections and extracts character links.  
- All collected characters are processed and filtered.
- Characters that pass the filter are displayed in the **[Gallery](https://nosfertm.github.io/perchance-character-database/acc-characters.html).**.
- Characters that DON'T pass the filter are **discarded**.
- **Credits are always preserved**, including the original username, nickname, or user ID.  

## ⚙️ Processing

- **Collection** (`perchance-comment-scraper.yaml`, every 2 hours) saves new shares to `scrape/perchance_comments/Raw/` on the `perchance_comments` branch, skipping characters already collected or published.
- **Processing** (`process-raw-characters.yaml`) takes the oldest Raw characters, drops duplicates and broken shares, classifies the rest with free AI providers (Gemini, Mistral, Groq, OpenRouter, Workers AI; the ones without a key are skipped) and commits the accepted ones to [perchance-character-database](https://github.com/nosfertm/perchance-character-database), which publishes them to the gallery.
- Characters the AI refuses or is unsure about go to `Manual Review`, illegal content to `Quarantine`, duplicates and invalid shares to `Discarded`, each with a `_reason.json`.
- Code and tests: `.github/scripts/processor/` (`npm test`; the tests expect the database repo checked out next to this one, or `DB_REPO` pointing to it).

## ❌ Content Removal  

If you want your character removed from the gallery, **open an issue [here](https://github.com/nosfertm/perchance-character-database/issues/new?template=report-content.yaml)**  

We will process removal requests as soon as possible.  

## 🔄 Opting Out  

Since the characters are shared in a public space, we assume there is no issue in making them available to others.  

However, if you **do not** want your character to be collected by the scraper, **include `NOSCRAPE` in your comment**, like this:  

```
Here's my character https://perchance.org/ai-character-chat?data=My_Character~123456789.gz. NOSCRAPE
```

The scraper will **automatically ignore** any comment containing `NOSCRAPE`.  

## 🛠️ Disclaimer  

This tool is meant for **archival and sharing** purposes only. We respect the creators' rights and will comply with any legitimate removal requests.  

If you have any concerns, feel free to reach out via the **[Issues](https://github.com/nosfertm/perchance-character-database/issues)**. 
