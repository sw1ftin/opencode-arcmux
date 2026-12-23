import { randomBytes } from "node:crypto";

export const DISCORD_APP_ID = "1583863235755507824";

export const DISCORD_URL = "https://arcmux.net/r/claude";

export const DISCORD_ICON_ASSET = "arcmux-icon";

const PRESENCE_PAIRS = [
  { details: "Vibing with ARCMUX", state: "Tokens burning, coffee brewing" },
  { details: "Vibecoding with ARCMUX", state: "One more prompt, I swear" },
  { details: "Letting ARCMUX cook", state: "The AI said it should work" },
  { details: "ARCMUX is my senior developer", state: "Accepting all changes" },
  { details: "Powered by ARCMUX and delusion", state: "Tests passed. Suspicious." },
  { details: "Overengineering with ARCMUX", state: "Just one more refactor" },
  { details: "ARCMUX after dark", state: "Shipping features at 3 AM" },
  { details: "Pair programming with ARCMUX", state: "It works on my machine" },
  { details: "ARCMUX and chill", state: "Turning TODOs into DONEs" },
  { details: "Prompting reality with ARCMUX", state: "Prompt. Pray. Push." },
  { details: "Cooking code with ARCMUX", state: "Currently blaming the compiler" },
  { details: "In a situationship with ARCMUX", state: "Reading the diff is optional" },
  { details: "Outsourcing my brain to ARCMUX", state: "Zero thoughts, full context" },
  { details: "ARCMUX-powered chaos", state: "Fixing bugs I just created" },
  { details: "Manifesting features with ARCMUX", state: "Somewhere between genius and disaster" },
  { details: "ARCMUX made me do it", state: "Git commit and pray" },
  { details: "Trusting the process with ARCMUX", state: "99 bugs and a context window" },
  { details: "ARCMUX-driven development", state: "The stack trace is my roadmap" },
  { details: "ARCMUX is carrying this project", state: "Writing tomorrow's technical debt" },
  { details: "One prompt away from greatness", state: "Currently negotiating with TypeScript" },
  { details: "ARCMUX is typing...", state: "Context window getting smaller" },
  { details: "Professionally vibecoding with ARCMUX", state: "Powered by caffeine and optimism" },
  { details: "OpenCode × ARCMUX", state: "Production is my playground" },
  { details: "Summoning features with ARCMUX", state: "Compiling excuses..." },
  { details: "Delegating everything to ARCMUX", state: "One more prompt, I swear" },
];

const BUTTON_LABELS = [
  "Try ARCMUX",
  "Start Vibecoding",
  "Let ARCMUX Cook",
  "Get Claude via ARCMUX",
  "Explore ARCMUX",
  "Join the Vibe",
  "Get My Setup",
  "Where I Get My AI",
  "Meet My AI",
  "Unlock ARCMUX",
  "Start Cooking",
  "Discover ARCMUX",
  "Code with Claude",
  "See the Magic",
];

function randomIndex(length, random) {
  const value = Number(random());
  const normalized = Number.isFinite(value) ? Math.min(Math.max(value, 0), 0.999999999) : 0;
  return Math.floor(normalized * length);
}

export function pickPresenceActivity({ random = Math.random, startTimestamp = Date.now(), icon = DISCORD_ICON_ASSET } = {}) {
  const pair = PRESENCE_PAIRS[randomIndex(PRESENCE_PAIRS.length, random)];
  const label = BUTTON_LABELS[randomIndex(BUTTON_LABELS.length, random)];

  return {
    type: 0,
    details: pair.details,
    details_url: DISCORD_URL,
    state: pair.state,
    state_url: DISCORD_URL,
    timestamps: { start: startTimestamp },
    assets: {
      large_image: icon,
      large_text: "ARCMUX",
      large_url: DISCORD_URL,
    },
    buttons: [{ label, url: DISCORD_URL }],
    instance: false,
  };
}

export const PRESENCE_TEXT_CHOICES = Object.freeze({
  pairs: PRESENCE_PAIRS,
  buttonLabels: BUTTON_LABELS,
});

export function makeNonce() {
  return randomBytes(8).toString("hex");
}
