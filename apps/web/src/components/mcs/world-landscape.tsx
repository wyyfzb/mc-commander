import { memo, useId } from 'react'
import type { WeatherType } from '@/api/types'
import '@/styles/world-landscape.css'

type World = 'overworld' | 'nether' | 'end'
export type WorldSky = 'day' | 'noon' | 'evening' | 'midnight'

/** 维度决定地貌；时段与天气是场景的视觉线索，权威读数仍由宿主文字表达。 */
export const WorldLandscape = memo(function WorldLandscape({
  world,
  sky = 'day',
  weather,
}: {
  world: World
  sky?: WorldSky
  weather?: WeatherType | null
}) {
  const id = useId()
  const night = sky === 'midnight'
  return (
    <div
      aria-hidden
      className="mcs-landscape"
      data-world={world}
      data-sky={sky}
      data-weather={weather}
    >
      <svg
        viewBox="0 0 440 150"
        preserveAspectRatio="xMaxYMid slice"
        shapeRendering="crispEdges"
        focusable="false"
      >
        <defs>
          <linearGradient id={id} x2="0" y2="1">
            <stop stopColor="var(--sky)" />
            <stop offset=".6" stopColor="var(--horizon)" />
            <stop offset="1" stopColor="var(--light)" />
          </linearGradient>
        </defs>
        <path fill={`url(#${id})`} d="M0 0H440V150H0Z" />
        {world === 'nether' ? (
          <Cavern />
        ) : world === 'end' ? (
          <Islands />
        ) : (
          <PineLake id={id} night={night} />
        )}
        {world === 'overworld' && weather != null && <WeatherLayer />}
      </svg>
    </div>
  )
})

const RAIN_DROPS = Array.from({ length: 30 }, (_, i) => ({
  x: (i * 67 + 13) % 440,
  y: (i * 43 + 7) % 150,
  length: 4 + (i % 3) * 2,
}))

function RainPattern() {
  return (
    <g stroke="var(--light)" strokeWidth="1" opacity=".55">
      {RAIN_DROPS.map(({ x, y, length }, i) => (
        <path key={i} d={`M${x} ${y}l-2 ${length}`} />
      ))}
    </g>
  )
}

function WeatherLayer() {
  return (
    <g>
      <rect className="mcs-weather-shade" width="440" height="150" fill="var(--weather-shade)" />
      <g className="mcs-weather-rain">
        <g className="mcs-weather-rain-fall">
          <RainPattern />
          <g transform="translate(0 -150)">
            <RainPattern />
          </g>
        </g>
      </g>
      <g className="mcs-weather-lightning">
        <path fill="var(--light)" d="M352 24h8l-4 14h7l-14 25 4-17h-7z" />
      </g>
      <rect className="mcs-weather-flash" width="440" height="150" fill="var(--light)" />
    </g>
  )
}

function PineLake({ id, night }: { id: string; night: boolean }) {
  return (
    <>
      <defs>
        <g id={`${id}-pine`}>
          <path
            fill="currentColor"
            d="M-2 0V-8H-15V-14H-11V-20H-8V-26H-4V-32H4V-26H8V-20H11V-14H15V-8H2V0Z"
          />
          <path
            fill="var(--leaf)"
            opacity=".55"
            d="M-4-32H0V-30H-4ZM-8-26H-2V-24H-8ZM-11-20H-4V-18H-11ZM-15-14H-6V-12H-15Z"
          />
        </g>
      </defs>
      <g fill="var(--light)">
        <g className="mcs-landscape-sun">
          <path opacity=".12" d="M320 34H356V70H320Z" />
          <path opacity=".28" d="M324 38H352V66H324Z" />
          <path d="M328 42H348V62H328Z" />
        </g>
        {night ? (
          <path d="M144 22h2v2h-2zM281 12h2v2h-2zM239 34h3v3h-3zM379 19h2v2h-2zM311 28h2v2h-2zM406 41h3v3h-3zM191 40h2v2h-2zM298 56h2v2h-2z" />
        ) : (
          <path
            opacity=".45"
            d="M105 28h34v-4h19v4h14v3h-67zM229 41h22v-4h19v4h12v3h-53zM366 27h37v3h-37zM183 52h19v3h-19z"
          />
        )}
      </g>
      <path
        fill="var(--far)"
        d="M0 80H135V73H157V66H180V71H195V78H211V84H241V77H257V72H271V66H283V71H301V81H330V76H351V69H371V61H388V66H408V78H440V150H0Z"
      />
      <path
        fill="var(--ridge)"
        d="M0 94H140V83H180V90H205V98H260V86H310V91H333V97H360V86H399V93H440V150H0Z"
      />
      <g color="var(--ridge)">
        <use href={`#${id}-pine`} transform="translate(198 100) scale(.8)" />
        <use href={`#${id}-pine`} transform="translate(354 107) scale(.8)" />
        <use href={`#${id}-pine`} transform="translate(375 106)" />
      </g>
      <path fill="var(--lake)" d="M0 109H440V150H0Z" />
      <path
        fill="var(--light)"
        opacity=".4"
        d="M296 122h27v2h-27zM268 127h33v2h-33zM232 142h24v1h-24zM324 136h41v2h-41zM193 119h31v2h-31zM306 146h16v1h-16zM344 117h10v1h-10z"
      />
      <path
        fill="var(--near)"
        d="M227 106H319V115H227ZM0 107H166V115H197V125H211V150H0ZM340 122H364V114H407V102H440V150H340Z"
      />
      <path
        fill="var(--leaf)"
        d="M225 104H320V108H225ZM340 120H364V123H340ZM364 112H406V115H364Z"
      />
      <g color="var(--near)">
        <use href={`#${id}-pine`} transform="translate(167 122) scale(1.65)" />
        <use href={`#${id}-pine`} transform="translate(197 129)" />
        <use href={`#${id}-pine`} transform="translate(388 121) scale(1.65)" />
        <use href={`#${id}-pine`} transform="translate(415 115) scale(2.2)" />
        <use href={`#${id}-pine`} transform="translate(439 118) scale(1.25)" />
      </g>
      <path fill="var(--timber)" d="M246 82H293V105H246Z" />
      <path fill="var(--door)" d="M264 88H274V105H264ZM278 58H284V76H278Z" />
      <path fill="var(--window)" d="M251 89H259V99H251ZM280 89H288V99H280Z" />
      <path
        fill="var(--roof)"
        d="M238 85V79H244V74H250V69H256V64H262V60H277V64H282V69H288V74H294V79H300V85Z"
      />
      <path
        fill="var(--slate)"
        d="M238 79H270V81H238ZM244 74H268V76H244ZM250 69H267V71H250ZM256 64H265V66H256Z"
      />
      <path fill="var(--light)" opacity=".45" d="M280 50h4v4h-4zM284 43h4v4h-4zM289 36h3v3h-3z" />
    </>
  )
}

function Cavern() {
  return (
    <>
      <path
        fill="var(--far)"
        d="M0 0H440V51H424V32H411V19H384V42H370V27H353V34H342V20H323V26H312V12H270V24H258V38H241V24H220V16H170V41H0Z"
      />
      <path
        fill="var(--ridge)"
        d="M0 0H440V28H422V17H398V11H375V19H358V9H290V15H260V6H201V18H171V30H0Z"
      />
      <path
        fill="var(--lava)"
        d="M159 29H169V124H159ZM239 23H243V101H239ZM350 14H355V104H350ZM397 10H406V125H397Z"
      />
      <path
        fill="var(--light)"
        d="M163 33h3v75h-3zM351 39h2v19h-2zM398 21h3v76h-3zM328 66h3v3h-3zM373 51h2v2h-2zM281 44h2v2h-2zM249 78h3v3h-3zM416 76h2v2h-2z"
      />
      <path
        fill="var(--far)"
        d="M0 90H136V75H180V80H218V97H245V91H254V81H265V68H275V81H287V85H307V89H337V81H355V74H371V83H399V92H440V150H0Z"
      />
      <path
        fill="var(--ridge)"
        d="M0 97H196V88H206V105H234V112H282V103H295V97H316V102H337V93H382V79H399V84H440V150H0Z"
      />
      <path fill="var(--lava)" d="M0 118H440V150H0Z" />
      <path
        fill="var(--light)"
        d="M0 118H440V121H0ZM238 129h29v2h-29zM194 140h34v2h-34zM286 136h9v2h-9z"
      />
      <path
        fill="var(--near)"
        d="M0 76H168V99H185V108H214V150H0ZM280 150V125H300V114H321V108H349V100H375V91H411V82H440V150Z"
      />
      <path
        fill="var(--far)"
        d="M281 125h19v3h-19zM300 114h21v3h-21zM321 108h28v3h-28zM349 100h26v3h-26z"
      />
      {[
        [304, 73, 1],
        [343, 86, 0.58],
        [388, 55, 0.93],
      ].map(([x, y, scale]) => (
        <g key={x} transform={`translate(${x} ${y}) scale(${scale})`}>
          <path fill="var(--ridge)" d="M0 0H9V42H0Z" />
          <path fill="var(--far)" d="M0 0H3V42H0ZM-18 5V-6H-13V-13H-7V-18H13V-13H19V-6H24V5Z" />
          <path fill="var(--lava)" d="M-13-11H-4V-2H-13ZM9-6H16V-1H9ZM16 4h2v14h-2z" />
          <path fill="var(--light)" d="M-11-9H-6V-4H-11Z" />
        </g>
      ))}
    </>
  )
}

function Islands() {
  return (
    <>
      <path
        fill="var(--light)"
        d="M155 22h2v2h-2zM273 27h2v2h-2zM239 39h3v3h-3zM396 9h2v2h-2zM311 28h2v2h-2zM426 41h3v3h-3zM188 40h2v2h-2zM329 56h2v2h-2z"
      />
      <path
        fill="var(--far)"
        d="M140 75h58v6h-7v6h-11v5h-30v-9h-10zM213 97h43v4h-6v8h-17v-3h-12v-4h-8zM342 57h39v6h-6v5h-10v6h-13v-7h-10z"
      />
      {[
        [251, 81, 0.78],
        [315, 114, 1.1],
        [371, 68, 0.85],
      ].map(([x, y, scale]) => (
        <g key={x} transform={`translate(${x} ${y}) scale(${scale})`}>
          <path fill="var(--near)" d="M24 0V-52H39V0Z" />
          <path fill="var(--ridge)" d="M24-52H28V0H24Z" />
          <path fill="var(--light)" d="M24-55H39V-52H24Z" />
          <path fill="var(--stone)" d="M0 0H73V6H65V12H58V18H47V24H29V18H15V12H8V6H0Z" />
          <path fill="var(--rim)" d="M0 0H73V5H0Z" />
        </g>
      ))}
    </>
  )
}
