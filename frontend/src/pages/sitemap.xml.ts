import vesselsData from '../data/vessels.json';

const SITE_URL = 'https://yatchbeast.store';

export async function GET() {
  const staticPages = [
    { loc: '/', priority: '1.0', changefreq: 'weekly' },
    { loc: '/fleet/', priority: '0.9', changefreq: 'weekly' },
    { loc: '/destinations/', priority: '0.8', changefreq: 'monthly' },
    { loc: '/experiences/', priority: '0.8', changefreq: 'monthly' },
    { loc: '/about/', priority: '0.8', changefreq: 'monthly' },
    { loc: '/cart/', priority: '0.7', changefreq: 'weekly' },
    { loc: '/login/', priority: '0.5', changefreq: 'monthly' },
    { loc: '/terms/', priority: '0.5', changefreq: 'yearly' },
    { loc: '/cookies/', priority: '0.5', changefreq: 'yearly' },
    { loc: '/sitemap/', priority: '0.5', changefreq: 'weekly' }
  ];

  const vesselUrls = vesselsData.map((v) => ({
    loc: `/fleet/${v.slug}/`,
    priority: '0.8',
    changefreq: 'monthly'
  }));

  const allUrls = [...staticPages, ...vesselUrls];
  const lastmod = new Date().toISOString().split('T')[0];

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${allUrls
  .map(
    (item) => `  <url>
    <loc>${SITE_URL}${item.loc}</loc>
    <lastmod>${lastmod}</lastmod>
    <changefreq>${item.changefreq}</changefreq>
    <priority>${item.priority}</priority>
  </url>`
  )
  .join('\n')}
</urlset>`;

  return new Response(xml, {
    headers: {
      'Content-Type': 'application/xml; charset=utf-8'
    }
  });
}
