import { memo } from 'react'

/* 岛面按等距网格绘制，前沿同时决定草皮、岩层和瀑布的接缝。 */
const rim = [
  [80, 298],
  [128, 322],
  [104, 334],
  [200, 382],
  [224, 370],
  [296, 406],
  [320, 418],
  [344, 406],
  [392, 430],
  [488, 382],
  [464, 370],
  [536, 334],
  [560, 346],
  [632, 310],
] as const

const depths = [55, 44, 89, 104, 140, 142, 158, 154, 146, 109, 106, 77, 81]
const summit = `${rim.join(' ')} 608,298 632,286 536,238 512,250 344,166 272,202 296,214 200,262 176,250`

function Cliff() {
  return rim.slice(1).map(([x, y], i) => {
    const [left, top] = rim[i]!
    const slope = y > top ? 0.5 : -0.5
    const width = Math.abs(x - left)
    const back = x < left
    return (
      <g
        key={i}
        transform={`translate(${left} ${top}) scale(${back ? -1 : 1} 1) matrix(1 ${slope} 0 1 0 0)`}
      >
        <rect width={width} height={depths[i]} fill="url(#scene-rock)" />
        {Array.from({ length: width / 24 }, (_, n) => {
          const depth = depths[i]! + ((n * 7 + i) % 4) * 9
          return (
            <g key={n} transform={`translate(${n * 24} 0)`}>
              <rect y="28" width="24" height={depth - 28} fill="url(#scene-rock)" />
              <rect width="24" height={36 + ((n + i) % 3) * 10} fill="var(--earth)" />
              <path d="M0 0H24V12H18V18H10V14H6V20H0Z" fill="var(--sod)" />
              <path d="M0 0H24V4H0Z" fill="var(--grass)" />
              <rect width="24" height={depth} fill="url(#scene-flecks)" />
              <rect
                width="24"
                height={depth}
                fill="var(--shade)"
                opacity={(x > left && y < top ? 0.32 : 0.03) + (n % 3) * 0.055}
              />
            </g>
          )
        })}
      </g>
    )
  })
}

function Pine({ x, y, scale }: { x: number; y: number; scale: number }) {
  return <use href="#scene-pine" transform={`translate(${x} ${y}) scale(${scale})`} />
}

function Cabin() {
  return (
    <g>
      <path d="M229 309L376 382 517 312 377 240Z" fill="var(--shade)" opacity=".32" />
      <g transform="matrix(1 .5 0 1 260 217)">
        <path d="M0 0H120V80H0Z" fill="var(--timber)" />
        <path d="M0 0H120V80H0Z" fill="url(#scene-boards)" />
        <path d="M0 0H120V14H0ZM0 70H120V80H0Z" fill="var(--eave)" />
        {[6, 54, 106].map((x) => (
          <rect key={x} x={x} width="10" height="76" fill="var(--post)" />
        ))}
        <use href="#scene-window" x="22" y="23" />
        <use href="#scene-window" x="71" y="23" />
      </g>
      <g transform="matrix(1 -.5 0 1 380 277)">
        <path d="M0 0L54 -60 108 0V80H0Z" fill="var(--wall)" />
        <path d="M0 0L54 -60 108 0V80H0Z" fill="url(#scene-boards)" />
        <path d="M0 65H108V80H0ZM0 0H108V9H0Z" fill="var(--timber)" />
        <path d="M0 0H9V72H0ZM99 0H108V72H99ZM50 -48H58V2H50Z" fill="var(--post)" />
        <use href="#scene-window" transform="translate(45 -29) scale(.67)" />
        <use href="#scene-window" transform="translate(69 23) scale(.86)" />
        <rect x="22" y="16" width="36" height="64" fill="var(--post)" />
        <rect x="27" y="21" width="26" height="59" fill="var(--timber)" />
        <rect x="32" y="26" width="16" height="15" fill="var(--lantern)" />
        <rect x="45" y="49" width="4" height="5" fill="var(--light)" />
        <path d="M13 75H65V82H13Z" fill="var(--edge)" />
      </g>
      <path d="M302 124L434 190 498 220 496 233 433 202 384 290 247 222V210Z" fill="var(--eave)" />
      <path d="M311 117L444 184 385 282 246 213Z" fill="var(--roof)" />
      {Array.from({ length: 7 }, (_, n) => (
        <g key={n} transform={`translate(${246 + n * 9} ${212 - n * 14})`}>
          <path d="M0 0L139 69 148 55 9 -14Z" fill={n % 2 ? 'var(--tile)' : 'var(--roof)'} />
          <path d="M0 0L139 69V74L0 5Z" fill="var(--ridge)" />
          <path d="M139 69L148 64V55L139 60Z" fill="var(--edge)" />
        </g>
      ))}
      <path d="M448 183L501 210 501 223 448 197 384 288 384 281Z" fill="var(--roof)" />
      <path d="M448 183L501 210V215L448 189Z" fill="var(--edge)" />
      <path d="M311 109L322 104 460 172 449 178Z" fill="var(--edge)" />
      <path d="M311 109L449 178V188L311 119Z" fill="var(--ridge)" />
      <path d="M449 178L460 172V182L449 188Z" fill="var(--roof)" />
      <path d="M305 157V91L327 102V168Z" fill="var(--roof)" />
      <path d="M327 168V102L343 94V144Z" fill="var(--ridge)" />
      <path d="M301 86L321 76 347 89 327 99Z" fill="var(--edge)" />
      <path d="M301 86L327 99 347 89V99L327 109 301 96Z" fill="var(--tile)" />
      <path
        d="M318 67V54H334V67ZM331 44V27H348V44ZM352 21V12H362V21Z"
        fill="var(--cloud)"
        opacity=".6"
      />
      <path d="M403 346L433 331 455 342 427 356 448 367 429 376 378 350Z" fill="var(--path)" />
    </g>
  )
}

export const AccessScene = memo(function AccessScene() {
  return (
    <svg aria-hidden="true" viewBox="0 0 720 630" className="access-scene" fill="none">
      <defs>
        <linearGradient id="scene-rock" x2="0" y2="1">
          <stop stopColor="var(--stone)" />
          <stop offset="1" stopColor="var(--deep)" />
        </linearGradient>
        <linearGradient id="scene-fall" x2="0" y2="1">
          <stop stopColor="var(--water)" />
          <stop offset="1" stopColor="var(--water)" stopOpacity="0" />
        </linearGradient>
        <linearGradient id="scene-foam" x2="0" y2="1">
          <stop stopColor="var(--ice)" stopOpacity=".68" />
          <stop offset="1" stopColor="var(--ice)" stopOpacity="0" />
        </linearGradient>
        <linearGradient id="scene-signal" x2="0" y2="1">
          <stop stopColor="var(--signal)" stopOpacity="0" />
          <stop offset="1" stopColor="var(--signal)" stopOpacity=".75" />
        </linearGradient>
        <radialGradient id="scene-aura">
          <stop stopColor="var(--signal)" stopOpacity=".82" />
          <stop offset="1" stopColor="var(--signal)" stopOpacity="0" />
        </radialGradient>
        <radialGradient id="scene-light">
          <stop stopColor="var(--light)" stopOpacity=".68" />
          <stop offset="1" stopColor="var(--light)" stopOpacity="0" />
        </radialGradient>
        <radialGradient id="scene-halo">
          <stop stopColor="var(--sun)" stopOpacity=".38" />
          <stop offset="1" stopColor="var(--sun)" stopOpacity="0" />
        </radialGradient>
        <pattern id="scene-flecks" width="36" height="38" patternUnits="userSpaceOnUse">
          <path
            d="M1 0H12V7H1ZM24 23H34V33H24ZM10 18H15V23H10Z"
            fill="var(--shade)"
            opacity=".23"
          />
          <rect x="4" y="31" width="6" height="6" fill="var(--ice)" opacity=".12" />
        </pattern>
        <pattern id="scene-boards" width="60" height="10" patternUnits="userSpaceOnUse">
          <path d="M0 0H60V2H0Z" fill="var(--post)" opacity=".36" />
        </pattern>
        <g id="scene-window">
          <rect x="-4" y="-4" width="35" height="36" fill="var(--post)" />
          <rect width="27" height="28" fill="var(--lantern)" />
          <path d="M0 7H27V18H0Z" fill="var(--light)" />
          <path d="M0 13H27V16H0ZM12 0H15V28H12Z" fill="var(--timber)" />
          <circle cx="13" cy="15" r="49" fill="url(#scene-light)" opacity=".65" />
        </g>
        <g id="scene-pine">
          <path d="M-42 3L-7 -13 43 -2 8 16Z" fill="var(--shade)" opacity=".24" />
          <rect x="-6" y="-65" width="12" height="65" fill="var(--post)" />
          {[0, 1, 2, 3].map((i) => (
            <g key={i} transform={`translate(0 ${-40 - 26 * i}) scale(${1 - 0.2 * i} 1)`}>
              <path d="M-46 -14L0 -35 46 -14 0 7Z" fill="var(--shoot)" />
              <path d="M-46 -14L0 7V29L-28 16V10L-46 2Z" fill="var(--pine)" />
              <path d="M46 -14L0 7V29L23 18V12L46 2Z" fill="var(--fir)" />
            </g>
          ))}
        </g>
        <g id="scene-cloud">
          <path d="M0 12H22V0H60V7H96V20H62V25H18V20H0Z" fill="var(--cloud)" />
        </g>
        <g id="scene-block">
          <path d="M-16 0L0 -8 16 0 0 8Z" fill="var(--grass)" />
          <path d="M-16 0L0 8V24L-16 16Z" fill="var(--earth)" />
          <path d="M16 0L0 8V24L16 16Z" fill="var(--stone)" />
        </g>
      </defs>
      <circle cx="551" cy="85" r="99" fill="url(#scene-halo)" />
      <rect x="523" y="57" width="56" height="56" rx="2" fill="var(--sun)" />
      <path
        className="access-craters"
        d="M530 64H545V79H530ZM554 92H565V103H554ZM568 77H579V85H568Z"
        fill="var(--sky)"
        opacity=".13"
      />
      <g opacity=".64">
        <use href="#scene-cloud" x="65" y="108" />
        <use href="#scene-cloud" transform="translate(172 56) scale(.52)" />
        <use href="#scene-cloud" transform="translate(553 107) scale(.84)" />
      </g>
      <g opacity=".55" transform="translate(652 204) scale(.35)">
        <path d="M-95 0L0 -47 95 0 0 47Z" fill="var(--grass)" />
        <path d="M-95 0L0 47 95 0V53L38 81V110L0 129 -59 99V74L-95 56Z" fill="url(#scene-rock)" />
        <Pine x={-26} y={-5} scale={0.87} />
        <Pine x={21} y={12} scale={0.66} />
      </g>
      <g opacity=".9">
        <use href="#scene-block" x="67" y="413" />
        <use href="#scene-block" transform="translate(557 478) scale(.7)" />
        <use href="#scene-block" transform="translate(160 520) scale(.5)" />
        <use href="#scene-block" transform="translate(660 403) scale(1.28)" />
      </g>
      <Cliff />
      <polygon points={summit} fill="var(--grass)" />
      <polygon
        points={summit}
        fill="url(#scene-flecks)"
        transform="translate(0 -1)"
        opacity=".36"
      />
      <path
        d="M80 298L176 250 200 262 296 214 364 248 160 350Z M344 406L488 334 536 358 392 430Z"
        fill="var(--sod)"
        opacity=".5"
      />
      <path
        d="M198 285L245 306 221 318 268 342 243 354 309 387 272 394 210 362 228 353 182 330 205 319 170 302Z"
        fill="var(--shade)"
        opacity=".23"
      />
      <path
        d="M174 302L198 290 242 312 217 325 259 346 236 358 309 394 285 406 191 359 215 347 172 326 197 314Z"
        fill="var(--water)"
      />
      <path d="M271 394L295 382 320 394 296 406Z" fill="var(--water)" />
      <path d="M262 389L296 406V624L262 607Z" fill="url(#scene-fall)" />
      <path
        d="M264 390L272 394V550L264 546ZM283 400L289 403V510L283 507Z"
        fill="url(#scene-foam)"
      />
      <path
        d="M262 389L296 406M222 359L240 368M185 327L200 334"
        stroke="var(--ice)"
        strokeWidth="4"
      />
      <Pine x={259} y={265} scale={1.08} />
      <Pine x={211} y={276} scale={0.78} />
      <Pine x={496} y={272} scale={1.01} />
      <Pine x={533} y={281} scale={0.7} />
      <Cabin />
      <Pine x={150} y={309} scale={0.69} />
      <Pine x={348} y={381} scale={0.5} />
      <Pine x={542} y={326} scale={0.96} />
      <Pine x={585} y={316} scale={0.53} />
      <path d="M155 344L182 330 213 346 186 360Z" fill="var(--path)" />
      <path d="M171 14H221L206 325H186Z" fill="url(#scene-signal)" opacity=".43" />
      <rect x="194" y="14" width="4" height="315" fill="url(#scene-signal)" />
      <path d="M177 337L196 327 215 337V345L196 355 177 345Z" fill="var(--stone)" />
      <path d="M177 337L196 327 215 337 196 347Z" fill="var(--edge)" />
      <circle cx="196" cy="322" r="49" fill="url(#scene-aura)" />
      <path d="M185 337V316L196 311 207 316V337L196 342Z" fill="var(--signal)" />
      <path d="M185 316L196 311 207 316 196 322Z" fill="var(--ice)" />
      {[
        [236, 295],
        [253, 313],
        [246, 377],
        [318, 363],
        [398, 391],
        [422, 379],
        [499, 337],
        [518, 346],
        [144, 317],
      ].map(([x, y]) => (
        <g key={x} transform={`translate(${x} ${y})`}>
          <path d="M0 0V-12H4V-3L8 -5V0Z" fill="var(--pine)" />
          <rect x="-1" y="-13" width="6" height="6" fill="var(--light)" />
        </g>
      ))}
    </svg>
  )
})
