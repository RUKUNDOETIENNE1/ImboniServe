import React from 'react'
import Image from 'next/image'
import { useTranslation } from '@/lib/i18n/useTranslation'

/**
 * HeroVenueVisual — hospitality venue composition for the homepage hero
 * (Phase A). Uses the approved reference `02-imboniserve-hospitality-venue-master.png`.
 *
 * - 5 venue hotspots: Entrance, Dining Area, Bar, Kitchen, Terrace
 * - 5 capability callouts: Menu, Seating, Reservations, Events, Location
 * - Decorative/illustrative: not interactive; aria-hidden with labelled image.
 * - No autoplay / motion; reduced-motion safe by construction.
 * - Locale keys use t(key, fallback): locale edits are a separate approval gate.
 */

const HOTSPOTS = [
  { key: 'entrance', label: 'Entrance', style: { left: '6%', top: '14%' } },
  { key: 'dining', label: 'Dining Area', style: { left: '34%', top: '38%' } },
  { key: 'bar', label: 'Bar', style: { right: '8%', top: '30%' } },
  { key: 'kitchen', label: 'Kitchen', style: { left: '44%', bottom: '8%' } },
  { key: 'terrace', label: 'Terrace', style: { right: '14%', bottom: '24%' } },
]

const CALLOUTS = ['Menu', 'Seating', 'Reservations', 'Events', 'Location']

export function HeroVenueVisual() {
  const { t } = useTranslation()
  return (
    <div className="relative rounded-3xl overflow-hidden border border-white/15 shadow-2xl shadow-black/40 bg-imboni-blue">
      <picture>
        <source srcSet="/imgs/home/venue-master.webp" type="image/webp" />
        <Image
          src="/imgs/02-imboniserve-hospitality-venue-master.png"
          alt="A connected hospitality venue — entrance, dining, bar, kitchen and terrace working as one interactive experience"
          width={1672}
          height={941}
          priority
          loading="eager"
          fetchPriority="high"
          decoding="async"
          className="w-full h-full object-cover"
        />
      </picture>

      {/* Venue hotspots (illustrative markers) */}
      <div className="absolute inset-0" aria-hidden>
        {HOTSPOTS.map((h) => (
          <span
            key={h.key}
            className="absolute flex items-center gap-1.5"
            style={h.style as React.CSSProperties}
          >
            <span className="w-2.5 h-2.5 rounded-full bg-imboni-orange ring-4 ring-white/40 shadow" />
            <span className="rounded-full bg-white/95 text-imboni-blue px-2 py-0.5 text-[11px] font-semibold shadow">
              {t(`homepage.hero.hotspots.${h.key}`, h.label)}
            </span>
          </span>
        ))}
      </div>

      {/* Capability callouts */}
      <div className="absolute inset-x-3 bottom-3 flex flex-wrap justify-center gap-1.5" aria-hidden>
        {CALLOUTS.map((c) => (
          <span
            key={c}
            className="rounded-full bg-navy/80 border border-white/20 text-white px-3 py-1 text-[11px] font-medium backdrop-blur-sm"
          >
            {t(`homepage.hero.callouts.${c.toLowerCase()}`, c)}
          </span>
        ))}
      </div>
    </div>
  )
}