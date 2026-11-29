<script setup lang="ts">
import { withBase } from 'vitepress'

type DocItem = {
  title: string
  link: string
  description: string
}

type DocGroup = {
  label: string
  eyebrow: string
  items: DocItem[]
}

const groups: DocGroup[] = [
  {
    label: 'Start here',
    eyebrow: '01',
    items: [
      {
        title: 'Installation',
        link: '/',
        description: 'Requirements, one-command install, the desktop app, and first launch.'
      },
      {
        title: 'Quickstart',
        link: '/user/quickstart',
        description: 'Install, add an environment, connect an agent, and run the first command.'
      },
      {
        title: 'What is agens?',
        link: '/user/what-is-agens',
        description: 'The product, the three layers, what runs where, and what it is not.'
      },
      {
        title: 'Features',
        link: '/user/features',
        description: 'Everything available in the current release, from desktops to GPU jobs.'
      },
      {
        title: 'How agens works',
        link: '/user/how-it-works',
        description: 'Containers, sessions, storage, MCP servers, projects, and remote GPU.'
      }
    ]
  },
  {
    label: 'Guides',
    eyebrow: '02',
    items: [
      {
        title: 'User guide',
        link: '/user/',
        description: 'The guided path through the user documentation.'
      },
      {
        title: 'Using agens',
        link: '/user/using-agens',
        description: 'The desktop app, everyday CLI tasks, storage, updates, SSH, and MCP.'
      },
      {
        title: 'Environment variables',
        link: '/user/environment-variables',
        description: '.env files, disclosure rules, uploads, merge behavior, and secrets.'
      },
      {
        title: 'Remote GPU with Vast.ai',
        link: '/user/cloud-and-gpu',
        description: 'GPU templates, offers, provisioning, jobs, budgets, and archives.'
      },
      {
        title: 'Troubleshooting',
        link: '/user/troubleshooting',
        description: 'Fix installation, container, agent, SSH, MCP, and GPU problems.'
      }
    ]
  },
  {
    label: 'Reference',
    eyebrow: '03',
    items: [
      {
        title: 'agens manual',
        link: '/MANUAL',
        description: 'Templates, projects, stages, review, loops, runs, CLI, UI, and MCP tools.'
      },
      {
        title: 'Architecture',
        link: '/architecture',
        description: 'The runtime, mount model, state ownership, tool routing, and security boundaries.'
      },
      {
        title: 'Platform install manual',
        link: '/full-install',
        description: 'The complete Linux, macOS, and Windows install and agent connection guide.'
      },
      {
        title: 'Template reference',
        link: '/reference/',
        description: 'Every environment manifest field plus a complete staged-project template.'
      },
      {
        title: 'Agent authoring guide',
        link: '/reference/agents',
        description: 'The process an agent follows to design a template with the user.'
      }
    ]
  }
]
</script>

<template>
  <div class="agens-doc-groups">
    <section v-for="group in groups" :key="group.label" class="agens-doc-group">
      <div class="agens-doc-group-head">
        <span>{{ group.eyebrow }}</span>
        <h3>{{ group.label }}</h3>
      </div>
      <div class="agens-doc-grid">
        <a
          v-for="item in group.items"
          :key="item.link"
          class="agens-doc-card"
          :href="withBase(item.link)"
        >
          <span class="agens-doc-card-top">
            <strong>{{ item.title }}</strong>
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              <path
                d="M3 8h9M8.5 3.5 13 8l-4.5 4.5"
                fill="none"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
          </span>
          <span class="agens-doc-card-desc">{{ item.description }}</span>
        </a>
      </div>
    </section>
  </div>
</template>
