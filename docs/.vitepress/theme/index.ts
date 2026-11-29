import { h } from 'vue'
import type { Theme } from 'vitepress'
import DefaultTheme from 'vitepress/theme'

import '@fontsource-variable/inter'
import '@fontsource-variable/jetbrains-mono'

import './styles/custom.css'

import DocGrid from './components/DocGrid.vue'
import InstallTabs from './components/InstallTabs.vue'
import PageActions from './components/PageActions.vue'
import RepoLink from './components/RepoLink.vue'

export default {
  extends: DefaultTheme,

  Layout() {
    return h(DefaultTheme.Layout, null, {
      'doc-before': () => h(PageActions)
    })
  },

  enhanceApp({ app }) {
    app.component('DocGrid', DocGrid)
    app.component('InstallTabs', InstallTabs)
    app.component('PageActions', PageActions)
    app.component('RepoLink', RepoLink)
  }
} satisfies Theme
