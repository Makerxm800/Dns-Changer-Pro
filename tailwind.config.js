/** @type {import('tailwindcss').Config} */
// Dns-Changer-Pro identity: deep ink navy surfaces + teal/cyan "signal" accent.
// The existing `sky-*` / `slate-*` class names are remapped onto that palette so
// every component picks up the new look without a class-name rewrite.
export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      colors: {
        brand: {
          50: '#effdfa', 100: '#d7f9f0', 200: '#b2f2e2', 300: '#5eead4',
          400: '#2dd4cf', 500: '#0fb5ba', 600: '#0a939e', 700: '#0b7682',
        },
        // Accent: teal -> cyan signal (was generic sky blue)
        sky: {
          50: '#effdfa', 100: '#d7f9f0', 200: '#b2f2e2', 300: '#5eead4',
          400: '#2dd4cf', 500: '#0fb5ba', 600: '#0a939e', 700: '#0b7682',
          800: '#0a5560', 900: '#063f46', 950: '#04262e',
        },
        // Surfaces/text: ink navy tones (was neutral slate)
        slate: {
          50: '#f4f7fb', 100: '#e8eef6', 200: '#d3dde9', 300: '#b3c2d6',
          400: '#8fa3bc', 500: '#6d84a0', 600: '#4f6582', 700: '#354a63',
          800: '#1d2c42', 900: '#101c2e', 950: '#081120',
        },
      },
      fontFamily: {
        sans: ['Inter', '-apple-system', 'BlinkMacSystemFont', "'Segoe UI'", 'Roboto', 'Oxygen', 'Ubuntu', 'Cantarell', 'sans-serif'],
        mono: ["'JetBrains Mono'", 'ui-monospace', 'SFMono-Regular', 'Menlo', 'Consolas', 'monospace'],
      },
      keyframes: {
        'tab-enter': {
          '0%': { opacity: '0', transform: 'translateY(8px) scale(0.992)' },
          '100%': { opacity: '1', transform: 'translateY(0) scale(1)' },
        },
        'card-enter': {
          '0%': { opacity: '0', transform: 'translateY(10px)' },
          '100%': { opacity: '1', transform: 'translateY(0)' },
        },
        'modal-pop': {
          '0%': { opacity: '0', transform: 'scale(0.95) translateY(8px)' },
          '100%': { opacity: '1', transform: 'scale(1) translateY(0)' },
        },
        'context-pop': {
          '0%': { opacity: '0', transform: 'scale(0.96) translateY(-2px)' },
          '100%': { opacity: '1', transform: 'scale(1) translateY(0)' },
        },
        'fade-in': {
          '0%': { opacity: '0' },
          '100%': { opacity: '1' },
        },
        'toast-slide': {
          '0%': { opacity: '0', transform: 'translateX(20px) scale(0.96)' },
          '100%': { opacity: '1', transform: 'translateX(0) scale(1)' },
        },
        'icon-bob': {
          '0%, 100%': { transform: 'translateY(0)' },
          '50%': { transform: 'translateY(-2px)' },
        },
      },
      animation: {
        'pulse-slow': 'pulse 3s cubic-bezier(0.4, 0, 0.6, 1) infinite',
        'tab-enter': 'tab-enter 0.26s cubic-bezier(0.22, 1, 0.36, 1) both',
        'card-enter': 'card-enter 0.32s cubic-bezier(0.22, 1, 0.36, 1) both',
        'modal-pop': 'modal-pop 0.24s cubic-bezier(0.22, 1, 0.36, 1) both',
        'context-pop': 'context-pop 0.14s cubic-bezier(0.22, 1, 0.36, 1) both',
        'fade-in': 'fade-in 0.2s ease-out both',
        'toast-slide': 'toast-slide 0.25s cubic-bezier(0.22, 1, 0.36, 1) both',
        'icon-bob': 'icon-bob 2.2s ease-in-out infinite',
      },
    },
  },
  plugins: [],
};
