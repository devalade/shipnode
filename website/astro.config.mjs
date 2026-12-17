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
      description: 'Deploy Node.js apps to a single VPS — zero-downtime, PM2, Caddy, SSH.',
      social: [
        { icon: 'github', label: 'GitHub', href: 'https://github.com/devalade/shipnode' },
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
            { label: 'Multi-environment', slug: 'docs/environments' },
            { label: 'Workers', slug: 'docs/workers' },
            { label: 'wattpm runtime', slug: 'docs/watt' },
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
