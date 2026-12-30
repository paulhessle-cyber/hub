# Hub 3.3

One screen for the day: the weather for the next 3 days, the surf, diesel prices within 2 miles, what's on the rota, heart rate, oxygen and sleep from the ring, birthdays coming up, and what's on the shopping list.

- **The app** (`index.html` and its icons) runs on GitHub Pages.
- **The helper** (`server.js`, set up by `install.sh`) runs on your droplet at **https://hub.screaminge.co.uk**. It gets the diesel prices from GOV.UK Fuel Finder, reads the shopping list from Two-Do, and receives the ring readings from your iPhone.
- **Sign-in** uses your SharedRota email and password. That one login unlocks the rota, the birthdays and the helper.

## Install

### 1. Put the files on GitHub

Create a new repository called `Hub` and upload every file:

`index.html` `manifest.webmanifest` `icon-180.png` `icon-192.png` `icon-512.png` `.nojekyll` `README.md` `server.js` `install.sh`

Then go to **Settings › Pages** and set **Branch: main**, folder **/ (root)**. The app will be at **https://paulhessle-cyber.github.io/hub/**.

### 2. Add the web address for the helper

At Fasthosts, open the DNS settings for **screaminge.co.uk** and add one record. Leave the existing records alone.

| Type | Name / Host | Value / Points to | TTL |
|---|---|---|---|
| A | `hub` | `165.227.229.9` | default |

### 3. Run the installer on the droplet

```
ssh root@165.227.229.9
git clone https://github.com/paulhessle-cyber/Hub.git
cd Hub && sudo bash install.sh
```

When it asks for the Fuel Finder keys, press Enter twice if you don't have them yet. If the DNS record isn't live yet, the installer tells you. Wait 15–30 minutes and run `sudo bash install.sh` again.

### 4. Open it on your phone

Go to **https://paulhessle-cyber.github.io/hub/**, sign in with your SharedRota login, and allow location. In Safari, tap Share, then Add to Home Screen.

## Diesel prices (Fuel Finder keys)

1. Register on the GOV.UK Fuel Finder developer portal (search "Access the latest fuel prices and forecourt data via API"), then create API credentials.
2. On the droplet, run `cd ~/Hub && sudo bash install.sh --fuel-keys` and paste the client ID and secret.
3. Check it's working with `curl https://hub.screaminge.co.uk/api/status`. Within about a minute, `forecourts` and `dieselPrices` should be in the thousands.

The helper downloads every forecourt twice a day and the prices every 5 minutes, one request at a time to stay inside the API limits. The keys are kept in `/etc/hub/fuel.env`, which only root can read. They never go on GitHub or onto your phone.

## Ring (RingConn)

The Ring tile shows today's average heart rate and blood oxygen, and your last proper sleep. RingConn has no API for this, so the readings go **RingConn app → Apple Health → a Shortcut on your iPhone → the helper → Hub**.

**To set it up:** update the helper (see below), then open the Ring tile in Hub and follow the steps. It gives you the address and key to copy.

- **When it updates:** whenever the Shortcut runs. Its automation can run when you open an app you use a lot, and the tile has an **Update now** button. A set time of day doesn't work well, because iPhones lock Health data when they're locked.
- **Averages:** heart rate and oxygen count from midnight. Until the first readings of the day arrive, the tile keeps yesterday's and says so.
- **Sleep:** this is the most recent sleep of 3 hours or more, whatever the time of day, so it's right after a night shift too. If you're up for less than 3 hours in the middle, it still counts as one sleep. Time awake isn't counted.
- **Where it's kept:** only the latest set of readings, in `/var/lib/hub/ring.json` on the droplet. Nothing goes on GitHub.
- **Who can see it:** the tile only shows when "This phone is" is set to Paul. That hides it but doesn't lock it, because the SharedRota login is shared.
- **If you also wear an Apple Watch:** add the filter "Source is RingConn" to each Find Health Samples action, or the two get mixed together.
- **New key:** `sudo rm /etc/hub/ring.env && cd ~/Hub && sudo bash install.sh`, then copy the new key into the Shortcut.

## Updating

```
cd ~/Hub && git pull && sudo bash install.sh
```

The app updates by itself when you upload new files to GitHub.

## Good to know

- **Places:** pick "＋ Add a place…" from the menu and search for a town or postcode. "Edit or delete places…" removes them. Places are saved on each phone.
- **Shopping list:** this is the Two-Do list with "shop" in its name. If there isn't one, it's the General list. Greyed-out (14-day-old) and ticked items aren't counted.
- **Rota and birthdays:** these come straight from SharedRota's Firebase. "Next 3 days" means today, tomorrow and the day after.
- **Logs:** `journalctl -u hub -n 50`
- **Weather:** from Open-Meteo, which is free and needs no key.
