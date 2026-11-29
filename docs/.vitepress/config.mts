import { defineConfig } from 'vitepress'

const repo = 'https://github.com/satyaudaybandaru/agens-runtime'
const base = (process.env.DOCS_BASE || '/agens-runtime/').replace(/\/?$/, '/')
const siteUrl = (
  process.env.DOCS_SITE_URL || `https://satyaudaybandaru.github.io${base}`
).replace(/\/?$/, '/')

/**
 * GitHub-compatible heading ids, so in-repo anchors and Pages anchors agree.
 * VitePress' default prefixes leading digits with an underscore; GitHub does not.
 */
function githubSlugify(value: string) {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s+/g, '-')
}

export default defineConfig({
  lang: 'en-US',
  title: 'agens',
  titleTemplate: ':title · agens',
  description:
    'agens is an MCP-native environment broker. Install containerized Linux environments and expose a desktop, shell, skills, and workflows to any MCP-capable agent.',
  base,
  cleanUrls: true,
  lastUpdated: true,
  metaChunk: true,
  appearance: true,
  srcExclude: ['public/**', 'deploy/**', 'scripts/**', 'README.md', 'user/README.md'],

  head: [
    ['link', { rel: 'icon', type: 'image/png', href: `${base}assets/agens-icon.png` }],
    ['link', { rel: 'apple-touch-icon', href: `${base}assets/agens-icon.png` }],
    ['meta', { name: 'theme-color', content: '#070707' }],
    ['meta', { name: 'color-scheme', content: 'light dark' }],
    ['meta', { property: 'og:type', content: 'website' }],
    ['meta', { property: 'og:site_name', content: 'agens' }],
    ['meta', { property: 'og:title', content: 'agens — Runtime Environments' }],
    [
      'meta',
      {
        property: 'og:description',
        content:
          'An MCP-native environment broker for containerized agent environments. Desktop, shell, skills, workflows, staged projects, and remote GPU.',
      }
    ],
    ['meta', { property: 'og:image', content: `${siteUrl}assets/agens-icon.png` }],
    ['meta', { name: 'twitter:card', content: 'summary' }],
    ['meta', { name: 'twitter:title', content: 'agens — Runtime Environments' }],
    [
      'meta',
      {
        name: 'twitter:description',
        content:
          'An MCP-native environment broker for containerized agent environments.'
      }
    ]
  ],

  sitemap: {
    hostname: siteUrl
  },

  markdown: {
    lineNumbers: true,
    anchor: {
      slugify: githubSlugify
    },
    headers: {
      slugify: githubSlugify
    },
    theme: {
      light: 'github-light',
      dark: 'github-dark'
    }
  },

  themeConfig: {
    logo: '/assets/agens-icon.png',
    siteTitle: 'agens',

    nav: [
      { text: 'Install', link: '/', activeMatch: '^/$' },
      { text: 'Guide', link: '/user/', activeMatch: '^/user/' },
      { text: 'Manual', link: '/MANUAL', activeMatch: '^/MANUAL' },
      { text: 'Reference', link: '/reference/', activeMatch: '^/reference/' }
    ],

    sidebar: [
      {
        text: 'Get started',
        items: [
          { text: 'Installation', link: '/' },
          { text: 'Quickstart', link: '/user/quickstart' },
          { text: 'What is agens?', link: '/user/what-is-agens' },
          { text: 'Features', link: '/user/features' },
          { text: 'How agens works', link: '/user/how-it-works' }
        ]
      },
      {
        text: 'Guides',
        items: [
          { text: 'User guide', link: '/user/' },
          { text: 'Using agens', link: '/user/using-agens' },
          { text: 'Environment variables', link: '/user/environment-variables' },
          { text: 'Remote GPU with Vast.ai', link: '/user/cloud-and-gpu' },
          { text: 'Troubleshooting', link: '/user/troubleshooting' }
        ]
      },
      {
        text: 'Reference',
        items: [
          { text: 'agens manual', link: '/MANUAL' },
          { text: 'Architecture', link: '/architecture' },
          { text: 'Platform install manual', link: '/full-install' },
          { text: 'Template reference', link: '/reference/' },
          { text: 'Agent authoring guide', link: '/reference/agents' }
        ]
      }
    ],

    socialLinks: [{ icon: 'github', link: repo }],

    search: {
      provider: 'local',
      options: {
        detailedView: true,
        translations: {
          button: {
            buttonText: 'Search docs',
            buttonAriaLabel: 'Search docs'
          },
          modal: {
            displayDetails: 'Display detailed list',
            resetButtonTitle: 'Reset search',
            backButtonTitle: 'Close search',
            noResultsText: 'No results for',
            footer: {
              selectText: 'to select',
              selectKeyAriaLabel: 'enter',
              navigateText: 'to navigate',
              navigateUpKeyAriaLabel: 'up arrow',
              navigateDownKeyAriaLabel: 'down arrow',
              closeText: 'to close',
              closeKeyAriaLabel: 'escape'
            }
          }
        }
      }
    },

    editLink: {
      pattern: `${repo}/edit/main/docs/:path`,
      text: 'Edit this page on GitHub'
    },

    lastUpdated: {
      text: 'Last updated',
      formatOptions: {
        dateStyle: 'medium'
      }
    },

    outline: {
      level: [2, 3],
      label: 'On this page'
    },

    docFooter: {
      prev: 'Previous page',
      next: 'Next page'
    },

    darkModeSwitchLabel: 'Appearance',
    lightModeSwitchTitle: 'Switch to light theme',
    darkModeSwitchTitle: 'Switch to dark theme',
    sidebarMenuLabel: 'Menu',
    returnToTopLabel: 'Return to top',
    externalLinkIcon: true,

    footer: {
      message:
        'Released under the MIT License. agens is in alpha — APIs and templates may change.',
      copyright: `Copyright © ${new Date().getFullYear()} agens`
    }
  }
})
