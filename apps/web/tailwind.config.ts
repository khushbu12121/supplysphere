import type { Config } from "tailwindcss";

// SupplySphere tokens: graphite-blue plant chrome, clean work surface, safety amber for action/attention only.
export default {
  content: ["./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        graphite: { 950: "#111C24", 900: "#1A2833", 800: "#243644", 700: "#33495A", 500: "#5E7587", 300: "#A9B8C3" },
        surface: { DEFAULT: "#F5F6F4", raised: "#FFFFFF", sunken: "#ECEEEA", line: "#D9DDD8" },
        ink: { DEFAULT: "#1B2329", soft: "#4A565F", faint: "#7A858C" },
        amber: { 50: "#FFF7E5", 100: "#FDEBC2", 400: "#F2B53A", 500: "#E8A317", 600: "#C4850A", 700: "#94630A" },
        ok: { 50: "#E9F5EE", 600: "#1F7A4D", 700: "#17603C" },
        warn: { 50: "#FFF4E0", 600: "#B26A00" },
        bad: { 50: "#FCECEA", 600: "#B3261E", 700: "#8E1D17" },
        info: { 50: "#E8F1F8", 600: "#2565A0" },
      },
      fontFamily: {
        sans: ["Barlow", "system-ui", "sans-serif"],
        display: ["'Barlow Semi Condensed'", "Barlow", "sans-serif"],
      },
      fontSize: { "2xs": ["0.6875rem", "1rem"] },
      borderRadius: { DEFAULT: "4px", lg: "6px" },
      boxShadow: { panel: "0 1px 0 rgba(17,28,36,0.06)", pop: "0 8px 24px -8px rgba(17,28,36,0.28)" },
    },
  },
  plugins: [],
} satisfies Config;
