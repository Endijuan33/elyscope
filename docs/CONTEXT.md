You are helping me build ELYSCOPE, an AI trading agent and research lab on the Elysium chain. Read this whole brief, save it as docs/CONTEXT.md in the repo (github.com/elyscope), and re-read it before every task. Ask me before guessing anything that isn't written here.

WHAT ELYSCOPE IS An AI trading agent that checks the builders before it buys. Most agents only check the chart. Elyscope also checks whether the team and the tech are real. It's a research lab for builders, not just a trading bot.

THE PIPELINE (fixed order, never skip a step)

Signal bot: watches Elysium (chain id 99901, gas token HYPE) 24/7 and flags every new token launch (Montra launchpad, Uniswap v4 pools). Montra API: https://api.montramarkets.xyz. Docs: https://montramarkets.xyz/llms.txt
On-chain checks: contract permissions (mint, owner, blacklist, pause), liquidity size and lock, holder distribution and top 10 %, connected wallets and clusters (bundles, snipers), and dev wallet behavior (sells, past launches, rugs). Output an on-chain score plus clear pass/fail reasons.
GitHub and code check (the main differentiator): find the project's repo (from its site/X/bio). Does it exist? Real commit history over time, or everything pushed in one day? Number of contributors, account age, forks vs. original work. Does the code actually run, and does it match what the project claims? Output a builder score plus reasons. No GitHub, or a red flag, means NO buy.
Elysium Builders List: every dev/team that passes steps 2 and 3 gets added to a public Builders List (site page + JSON). Each entry has: project, token CA, GitHub link, X link, on-chain score, builder score, date checked, the main evidence, and status (active / flagged / removed). Re-check listed builders on a schedule, and remove or flag them if they rug, abandon the repo, or the dev dumps. The list is public so anyone can see who's legit.
Small buy: only after everything passes, the agent buys a SMALL amount from its own fresh public wallet. It has a max trade size, take-profit / stop-loss, a daily loss limit and a kill switch. It posts the call before or at the same moment as the buy, never after.
MONEY / TOKENOMICS

Elyscope token fees, split at launch (permanent): 50% to a buyback wallet (buys back and burns the token), 50% to the agent wallet (trading capital). No dev share.
Weekly profit settlement: 60% buyback + burn of the Elyscope token, 30% stays in the agent wallet, 10% running costs. Only closed trades count, with a high-water mark (only new profit counts). A losing week means no profit buyback. Small amounts roll over to next week. Fees in and starting capital are capital, not profit.
Burns use the token's burn() function, not a transfer to a dead address.
PUBLIC PROOF A live page showing the agent wallet, every trade, balance, fees in, profit, tokens burned and the Builders List, plus a weekly recap post on X and Telegram.

HARD RULES

Private keys live only in a .env on the server (chmod 600, gitignored). Never in code, git, logs, chat or screenshots, and never sent to any AI. If I paste a key in chat, tell me it's burned.
Nothing sends a transaction unless DRY_RUN=false is set and the kill switch is off. All money moves go through one send function that enforces the limits.
Unknown data stays "unknown", never zero. Never invent numbers, prices or PnL.
Stack: TypeScript + viem on Node 20+, SQLite. Verify every contract address on-chain (Montra registry 0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7) before using it.
FIRST TASK Confirm you understand by summarizing the pipeline in 5 lines, then propose the repo structure and the order you'd build it in (signal bot, on-chain checks, GitHub check, Builders List, trading, public page). Don't write code until I say go.
