#!/usr/bin/env node
/* GRIP SPORTS — genera las páginas para Google (SEO): /p/<producto>/, /c/<categoría>/, sitemap.xml y robots.txt.

   La tienda es una sola página con rutas "#/..." que Google no indexa por separado. Este script crea, para cada
   producto y categoría ACTIVOS, una página HTML liviana con título, descripción, Open Graph, datos estructurados
   (schema.org Product) y el contenido básico; quien entra desde Google o desde un link compartido es llevado a la
   misma ficha de la tienda. No toca la base de datos ni el backend: solo LEE el catálogo público.

   Uso (Node 18+, desde la carpeta del backend):
     node scripts/generar-seo.js                       lee https://gripmedias-backend.onrender.com/products
     node scripts/generar-seo.js --api https://otro    otra URL de API
     node scripts/generar-seo.js --input catalogo.json archivo JSON con { "products": [...] } (modo sin internet)
     node scripts/generar-seo.js --out ../frontend     carpeta de salida (por defecto ./seo-out)
   Después copiar la carpeta de salida (p/, c/, sitemap.xml, robots.txt) a la raíz del repositorio del frontend.
   Conviene volver a correrlo cuando cambien precios, productos o categorías. */
"use strict";
const fs = require("fs");
const path = require("path");

const SITE = "https://gripmedias.com.ar";
const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf("--" + n); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const API = opt("api", "https://gripmedias-backend.onrender.com").replace(/\/+$/, "");
const OUT = path.resolve(opt("out", "./seo-out"));
const INPUT = opt("input", null);

const esc = (v) => String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const slug = (n) => String(n).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const ars = (n) => "$ " + Number(n).toLocaleString("es-AR");
const ID_RE = /^[a-z0-9][a-z0-9-]{0,99}$/;

function inStock(p) {
  if (Array.isArray(p.colors) && p.colors.length) return p.colors.some((c) => Number(c.stockTotal !== undefined ? c.stockTotal : c.stock) > 0);
  if (typeof p.stockTotal === "number") return p.stockTotal > 0;
  if (typeof p.available === "boolean") return p.available;
  return typeof p.stock === "number" ? p.stock > 0 : true;
}
function image(p) {
  const im = Array.isArray(p.images) && p.images.find((i) => i && typeof i.url === "string" && /^https:\/\/res\.cloudinary\.com\//.test(i.url));
  return im ? im.url : null;
}
const shortDesc = (p) => (p.description && String(p.description).trim() ? String(p.description).trim() : `${p.name} de ${p.brand || "GRIP SPORTS"}. ${p.category}. Envíos a todo el país.`).replace(/\s+/g, " ").slice(0, 155);

function head({ title, desc, url, type, img, ld }) {
  return `<!DOCTYPE html>
<html lang="es-AR">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}">
<link rel="canonical" href="${esc(url)}">
<meta name="robots" content="index, follow, max-image-preview:large">
<meta property="og:type" content="${type}">
<meta property="og:site_name" content="GRIP SPORTS">
<meta property="og:locale" content="es_AR">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:url" content="${esc(url)}">
${img ? `<meta property="og:image" content="${esc(img)}">\n<meta name="twitter:image" content="${esc(img)}">\n` : ""}<meta name="twitter:card" content="${img ? "summary_large_image" : "summary"}">
<meta name="twitter:title" content="${esc(title)}">
<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, "\\u003c")}</script>
<style>body{font-family:system-ui,sans-serif;max-width:720px;margin:40px auto;padding:0 16px;color:#18150F;background:#F4F0E6;line-height:1.5}a{color:#18150F}.btn{display:inline-block;background:#18150F;color:#F4F0E6;padding:12px 18px;text-decoration:none;border-radius:3px;margin-top:12px}img{max-width:100%;height:auto}</style>
</head>
<body>
`;
}

function productPage(p) {
  const url = `${SITE}/p/${p.id}/`, target = `/#/producto/${p.id}`, desc = shortDesc(p), img = image(p);
  const offers = { "@type": "Offer", url, priceCurrency: "ARS", price: String(p.price), availability: inStock(p) ? "https://schema.org/InStock" : "https://schema.org/OutOfStock", itemCondition: "https://schema.org/NewCondition" };
  if (p.offer && p.offer.endsAt) offers.priceValidUntil = String(p.offer.endsAt).slice(0, 10);
  const ld = { "@context": "https://schema.org", "@type": "Product", name: p.name, description: desc, sku: p.id, category: p.category, ...(p.brand ? { brand: { "@type": "Brand", name: p.brand } } : {}), ...(img ? { image: [img] } : {}), offers };
  const crumbs = { "@context": "https://schema.org", "@type": "BreadcrumbList", itemListElement: [
    { "@type": "ListItem", position: 1, name: "Inicio", item: SITE + "/" },
    { "@type": "ListItem", position: 2, name: p.category, item: `${SITE}/c/${slug(p.category)}/` },
    { "@type": "ListItem", position: 3, name: p.name, item: url }] };
  return head({ title: `${p.name} — ${p.category} | GRIP SPORTS`, desc, url, type: "product", img, ld: [ld, crumbs] }) + `<main>
<p><a href="/">GRIP SPORTS</a> › <a href="/c/${slug(p.category)}/">${esc(p.category)}</a></p>
<h1>${esc(p.name)}</h1>
${img ? `<img src="${esc(img)}" alt="${esc(p.name)}" width="600">\n` : ""}<p><strong>${ars(p.price)}</strong>${p.comparePrice ? ` <s>${ars(p.comparePrice)}</s>` : ""} — ${inStock(p) ? "Disponible" : "Sin stock"}</p>
<p>${esc(p.description || desc)}</p>
<p>10% de descuento pagando por transferencia. Envíos a todo el país.</p>
<a class="btn" href="${target}">Ver en la tienda y comprar</a>
</main>
<script>location.replace(${JSON.stringify(target)});</script>
</body>
</html>
`;
}

function categoryPage(cat, list) {
  const url = `${SITE}/c/${slug(cat)}/`, target = `/#/tienda/${encodeURIComponent(cat)}`;
  const desc = `Comprá ${cat.toLowerCase()} en GRIP SPORTS. Indumentaria y accesorios deportivos con envíos a todo el país.`.slice(0, 155);
  const ld = { "@context": "https://schema.org", "@type": "CollectionPage", name: cat, url, description: desc, mainEntity: { "@type": "ItemList", itemListElement: list.map((p, i) => ({ "@type": "ListItem", position: i + 1, url: `${SITE}/p/${p.id}/`, name: p.name })) } };
  return head({ title: `${cat} | GRIP SPORTS`, desc, url, type: "website", img: null, ld }) + `<main>
<p><a href="/">GRIP SPORTS</a></p>
<h1>${esc(cat)}</h1>
<ul>
${list.map((p) => `<li><a href="/p/${p.id}/">${esc(p.name)}</a> — ${ars(p.price)}</li>`).join("\n")}
</ul>
<a class="btn" href="${target}">Ver la categoría en la tienda</a>
</main>
<script>location.replace(${JSON.stringify(target)});</script>
</body>
</html>
`;
}

async function loadProducts() {
  if (INPUT) return JSON.parse(fs.readFileSync(INPUT, "utf8")).products;
  const res = await fetch(`${API}/products`);
  if (!res.ok) throw new Error("La API respondió " + res.status);
  return (await res.json()).products;
}
function write(rel, content) {
  const f = path.join(OUT, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, content, "utf8");
}

(async () => {
  const all = (await loadProducts()).filter((p) => p && p.active !== false && ID_RE.test(p.id) && p.name && p.category && Number(p.price) > 0);
  const cats = [...new Set(all.map((p) => p.category))];
  const today = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10); // fecha de Argentina
  all.forEach((p) => write(`p/${p.id}/index.html`, productPage(p)));
  cats.forEach((c) => write(`c/${slug(c)}/index.html`, categoryPage(c, all.filter((p) => p.category === c))));
  const urls = [[`${SITE}/`, "1.0"], ...cats.map((c) => [`${SITE}/c/${slug(c)}/`, "0.8"]), ...all.map((p) => [`${SITE}/p/${p.id}/`, "0.7"])];
  write("sitemap.xml", `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map(([u, pr]) => `  <url><loc>${esc(u)}</loc><lastmod>${today}</lastmod><priority>${pr}</priority></url>`).join("\n")}\n</urlset>\n`);
  write("robots.txt", `User-agent: *\nAllow: /\nDisallow: /admin/\n\nSitemap: ${SITE}/sitemap.xml\n`);
  console.log(`Listo: ${all.length} productos, ${cats.length} categorías → ${OUT}`);
})().catch((e) => { console.error("Error:", e.message); process.exit(1); });
