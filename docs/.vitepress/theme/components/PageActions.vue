<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useData, withBase } from 'vitepress'

const { page } = useData()
const state = ref<'idle' | 'copied' | 'error'>('idle')
const markdown = ref('')

const rawUrl = computed(() => withBase(`/raw/${page.value.relativePath}`))
const label = computed(() => {
  if (state.value === 'copied') return 'Copied'
  if (state.value === 'error') return 'Copy failed'
  return 'Copy as Markdown'
})

async function loadMarkdown() {
  if (markdown.value) return markdown.value
  const response = await fetch(rawUrl.value)
  if (!response.ok) throw new Error(`Failed to load markdown: ${response.status}`)
  markdown.value = await response.text()
  return markdown.value
}

function legacyCopy(text: string) {
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.top = '-9999px'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  textarea.select()
  const ok = document.execCommand('copy')
  textarea.remove()
  if (!ok) throw new Error('Copy command was rejected')
}

async function writeClipboard(text: string) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return
    } catch {
      // Fall through to the legacy path when the Clipboard API is blocked.
    }
  }
  legacyCopy(text)
}

async function copyAsMarkdown() {
  try {
    const text = await loadMarkdown()
    await writeClipboard(text)
    state.value = 'copied'
  } catch {
    state.value = 'error'
  }

  window.setTimeout(() => {
    state.value = 'idle'
  }, 1800)
}

onMounted(() => {
  loadMarkdown().catch(() => {
    // A failed prefetch is retried when the reader clicks the button.
  })
})
</script>

<template>
  <div class="agens-page-actions">
    <a
      class="agens-action"
      :href="rawUrl"
      target="_blank"
      rel="noreferrer"
      title="Open this page as raw markdown"
    >
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
        <path
          d="M5.5 3.5H3.75A1.75 1.75 0 0 0 2 5.25v7A1.75 1.75 0 0 0 3.75 14h7A1.75 1.75 0 0 0 12.5 12.25V10.5M9 2h5v5M14 2 7.5 8.5"
          fill="none"
          stroke="currentColor"
          stroke-width="1.4"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </svg>
      <span>View as Markdown</span>
    </a>
    <button
      class="agens-action"
      type="button"
      :data-state="state"
      :aria-label="label"
      aria-live="polite"
      @click="copyAsMarkdown"
    >
      <svg v-if="state !== 'copied'" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
        <rect
          x="5.25"
          y="5.25"
          width="8.25"
          height="8.25"
          rx="1.6"
          fill="none"
          stroke="currentColor"
          stroke-width="1.4"
        />
        <path
          d="M10.75 5V4.1A1.35 1.35 0 0 0 9.4 2.75H4.1A1.35 1.35 0 0 0 2.75 4.1v5.3a1.35 1.35 0 0 0 1.35 1.35H5"
          fill="none"
          stroke="currentColor"
          stroke-width="1.4"
          stroke-linecap="round"
        />
      </svg>
      <svg v-else viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
        <path
          d="m3 8.4 3.1 3.1L13 4.6"
          fill="none"
          stroke="currentColor"
          stroke-width="1.7"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </svg>
      <span>{{ label }}</span>
    </button>
  </div>
</template>
