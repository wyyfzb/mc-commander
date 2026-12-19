import { useState } from 'react'
import { cn } from '@/lib/utils'

const AVATAR_BASE = 'https://mc-heads.net/avatar'

interface PlayerAvatarProps {
  name: string
  isOnline: boolean
  isFakePlayer?: boolean
  size?: number
  className?: string
}

/** 用同一像素网格占位；假人的面罩和天线不依赖皮肤服务。 */
function PixelFace({ bot }: { bot: boolean }) {
  return (
    <svg viewBox="0 0 8 8" shapeRendering="crispEdges" className="size-full" aria-hidden="true">
      <path fill="currentColor" opacity="0.25" d="M0 0h8v8H0z" />
      {bot ? (
        <path
          fill="currentColor"
          d="M3 0h2v2H3zM1 2h6v1h1v3H7v1H1V6H0V3h1zm0 1v3h6V3zm1 1h1v1H2zm3 0h1v1H5z"
          fillRule="evenodd"
        />
      ) : (
        <path
          fill="currentColor"
          d="M0 0h8v4H7V3H5V2H3v1H1v1H0zm1 4h2v1H1zm4 0h2v1H5zM3 6h2v1H3z"
        />
      )}
    </svg>
  )
}

function Skin({ src, size }: { src: string; size: number }) {
  const [failed, setFailed] = useState(false)
  if (failed) return null
  return (
    <img
      src={src}
      alt=""
      width={size}
      height={size}
      loading="lazy"
      draggable={false}
      onError={() => setFailed(true)}
      className="absolute inset-0 size-full [image-rendering:pixelated]"
    />
  )
}

export function PlayerAvatar({
  name,
  isOnline,
  isFakePlayer = false,
  size = 32,
  className,
}: PlayerAvatarProps) {
  const src = `${AVATAR_BASE}/${encodeURIComponent(name)}/${size}`
  return (
    <span
      className={cn(
        'relative inline-flex shrink-0 select-none overflow-hidden rounded-mcs-xs bg-mcs-bg-secondary',
        isFakePlayer ? 'text-mcs-purple-fg' : 'text-mcs-text-muted',
        !isOnline && 'opacity-60 grayscale',
        className,
      )}
      style={{ width: size, height: size }}
      role={isFakePlayer ? 'img' : undefined}
      aria-label={isFakePlayer ? `${name}（假人）` : undefined}
      aria-hidden={!isFakePlayer}
    >
      <PixelFace bot={isFakePlayer} />
      {!isFakePlayer && <Skin key={src} src={src} size={size} />}
    </span>
  )
}
