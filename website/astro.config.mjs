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
