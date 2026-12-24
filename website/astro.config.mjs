// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

// https://astro.build/config
export default defineConfig({
  site: 'https://shipnode.dev',
  base: '/',
  integrations: [
    starlight({
      title: 'ShipNode',
      favicon: '/shipnode-mark.svg',
      description: 'Deploy Node.js apps and Cloudflare Workers to your own servers with PM2, wattpm or OpenOrange.',
      social: [
        { icon: 'github', label: 'GitHub', href: 'https://github.com/devalade/shipnode' },
      ],
      head: [
        {
          tag: 'meta',
          attrs: {
            property: 'og:image',
            content: 'https://shipnode.dev/shipnode-og.png',
          },
        },
        {
          tag: 'meta',
          attrs: {
            property: 'og:image:type',
            content: 'image/png',
          },
        },
        {
          tag: 'meta',
          attrs: {
            property: 'og:image:width',
            content: '1200',
          },
        },
        {
          tag: 'meta',
          attrs: {
            property: 'og:image:height',
            content: '630',
          },
        },
        {
          tag: 'meta',
          attrs: {
            property: 'og:image:alt',
            content: 'ShipNode — Deploy Node.js to your own VPS. A laptop connects to two servers and a database.',
          },
        },
        {
          tag: 'meta',
          attrs: {
            name: 'twitter:image',
            content: 'https://shipnode.dev/shipnode-og.png',
          },
        },
        {
          tag: 'meta',
          attrs: {
            name: 'twitter:image:alt',
            content: 'ShipNode — Deploy Node.js to your own VPS. A laptop connects to two servers and a database.',
          },
        },
      ],
      customCss: ['./src/styles/docs.css'],
      lastUpdated: true,
      components: {
        Header: './src/components/docs/Header.astro',
        Sidebar: './src/components/docs/Sidebar.astro',
        PageSidebar: './src/components/docs/PageSidebar.astro',
        PageTitle: './src/components/docs/PageTitle.astro',
      },
      sidebar: [
        {
          label: 'Getting started',
          collapsed: true,
          items: [
            { label: 'Introduction', slug: 'docs' },
            { label: 'Install', slug: 'docs/install' },
            { label: 'Quick start', slug: 'docs/quick-start' },
          ],
        },
        {
          label: 'Configuration',
          collapsed: true,
          items: [
            { label: 'shipnode.config.ts', slug: 'docs/configuration' },
            { label: 'Composition', slug: 'docs/composition' },
            { label: 'Multi-environment', slug: 'docs/environments' },
            { label: 'Workers', slug: 'docs/workers' },
          ],
        },
        {
          label: 'Runtimes',
          items: [
            { label: 'PM2', slug: 'docs/pm2' },
            { label: 'wattpm', slug: 'docs/watt' },
            { label: 'OpenOrange', slug: 'docs/orange' },
          ],
        },
        {
          label: 'Commands',
          collapsed: true,
          items: [{ autogenerate: { directory: 'docs/commands' } }],
        },
        {
          label: 'Recipes',
          collapsed: true,
          items: [
            { label: 'Hook recipes', slug: 'docs/recipes' },
          ],
        },
        {
          label: 'Operations',
          collapsed: true,
          items: [
            { label: 'CI/CD', slug: 'docs/ci-cd' },
            { label: 'Load balancer', slug: 'docs/load-balancer' },
            { label: 'Benchmarks', slug: 'docs/benchmarks' },
            { label: 'Backups', slug: 'docs/backups' },
            { label: 'Cloudflare Tunnel', slug: 'docs/cloudflare' },
            { label: 'Server hardening', slug: 'docs/hardening' },
            { label: 'Team users', slug: 'docs/users' },
          ],
        },
      ],
    }),
  ],
});
