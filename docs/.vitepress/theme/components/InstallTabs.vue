<script setup lang="ts">
import { computed, ref } from 'vue'

type Platform = 'unix' | 'windows'

const platforms: Array<{ id: Platform; label: string; hint: string }> = [
  { id: 'unix', label: 'Linux & macOS', hint: 'bash' },
  { id: 'windows', label: 'Windows', hint: 'PowerShell' }
]

const commands: Record<Platform, string> = {
  unix: [
    'git clone https://github.com/satyaudaybandaru/agens-runtime.git',
    'cd agens-runtime',
    'bash scripts/install/install.sh --all'
  ].join('\n'),
  windows: [
    'git clone https://github.com/satyaudaybandaru/agens-runtime.git',
    'cd agens-runtime',
    'powershell -NoProfile -ExecutionPolicy Bypass -File scripts\\install\\install.ps1 -All'
  ].join('\n')
}

const active = ref<Platform>('unix')
const copied = ref<Platform | null>(null)

const lines = computed(() =>
  commands[active.value].split('\n').map((line, index) => ({
    index,
    text: line,
    prompt: index < 2
  }))
)

async function copy() {
  try {
    await navigator.clipboard.writeText(commands[active.value])
    copied.value = active.value
    window.setTimeout(() => {
      copied.value = null
    }, 1600)
  } catch {
    copied.value = null
  }
}
</script>

<template>
  <div class="agens-install">
    <div class="agens-install-tabs" role="tablist" aria-label="Install platform">
      <button
        v-for="platform in platforms"
        :key="platform.id"
        class="agens-install-tab"
        :class="{ 'is-active': active === platform.id }"
        type="button"
        role="tab"
        :aria-selected="active === platform.id"
        @click="active = platform.id"
      >
        {{ platform.label }}
        <span>{{ platform.hint }}</span>
      </button>
      <button
        class="agens-install-copy"
        type="button"
        :aria-label="copied === active ? 'Copied' : 'Copy commands'"
        @click="copy"
      >
        <svg v-if="copied !== active" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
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
        <svg v-else viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
          <path
            d="m3 8.4 3.1 3.1L13 4.6"
            fill="none"
            stroke="currentColor"
            stroke-width="1.7"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
        {{ copied === active ? 'Copied' : 'Copy' }}
      </button>
    </div>

    <div class="agens-install-body" role="tabpanel">
      <pre><code><span
        v-for="line in lines"
        :key="line.index"
        class="agens-install-line"
      ><span v-if="line.prompt" class="t-prompt">$ </span>{{ line.text }}
</span></code></pre>
    </div>

    <p class="agens-install-note">
      <code>--all</code> / <code>-All</code> installs the desktop app too. Use
      <code>{{ active === 'unix' ? '--cli' : '-Cli' }}</code> for a CLI-only
      install. Preview with
      <code>{{ active === 'unix' ? '--dry-run' : '-DryRun' }}</code>. Run the
      installer as a normal desktop user, not as root.
    </p>
  </div>
</template>
