<template>
  <svg viewBox="0 0 320 164" fill="none" aria-hidden="true" focusable="false" preserveAspectRatio="xMaxYMax meet">
    <!-- Clouds and the paper plane's flight path -->
    <path fill="#fff" opacity=".82" d="M93 43a11 11 0 0 1 12-9 16 16 0 0 1 30 2q11-3 15 7ZM251 67q4-10 16-9a19 19 0 0 1 37 0q12-1 16 9Z"/>
    <circle cx="265" cy="37" r="21" fill="#ffd268"/>
    <path d="M3 94c37 3 63-31 47-36-21-7-14 48 66 2" stroke="#4990c4" stroke-width="1.4" stroke-linecap="round" stroke-dasharray="4 5"/>
    <g stroke="#20588f" stroke-linejoin="round" stroke-width="1.5">
      <path d="m108 51 45-17-14 35-13-12-9 6-1-7Z" fill="#fff"/>
      <path d="m117 63 4-10 32-19-27 23Z" fill="#6ca7d5"/>
    </g>
    <path d="M28 164q31-52 84-50c31-30 83-22 113-4q61-31 95-22v76Z" fill="#9fcfd4"/>
    <path d="M73 164v-40l72-24 35 7 107-21 33 9v69Z" fill="#9fc3df"/>
    <path d="m85 123 66-21v62H85zm141-25 65-12v78h-65z" fill="#ffedc9"/>
    <path d="m80 124 71-24m68-1 74-15 27 8" stroke="#447da8" stroke-width="5"/>
    <g stroke="#689bc1" stroke-width="6" stroke-dasharray="6 6">
      <path d="m94 131 58-18m-58 30 58-15m85-20 57-10m-57 26 57-9m-57 26 57-6"/>
    </g>
    <path d="m141 85 72-9v88h-72Z" fill="#fffbeb"/>
    <path d="m213 76 28 9v79h-28Z" fill="#89b5d7"/>
    <path d="m141 85 72-9 28 9" stroke="#447da8" stroke-width="5"/>
    <path d="m169 59 23-6 16 4v107h-39Z" fill="#ed9b6b"/>
    <path d="m193 54 15 3v107h-15Z" fill="#c16e52"/>
    <path d="M166 61l15-21 16 17 14 3-16-19-14-1m-15 21 30-4" fill="#3878a5"/>
    <path d="m195 41 16 19-15-3-15-17Z" fill="#245a88"/>
    <path d="M181 41V17" stroke="#4076a1" stroke-width="2"/>
    <path d="M182 17q9-4 19 1v11q-10-4-19-1Z" fill="#e67451"/>
    <circle cx="181" cy="74" r="9.5" fill="#fff" stroke="#b36544" stroke-width="1.5"/>
    <path d="M181 68v6l4 2" stroke="#275777" stroke-width="1.8" stroke-linecap="round"/>
    <path d="M174 151V98a7 7 0 0 1 14 0v53M146 94l17-2v12l-17 2zm0 22 17-2v12l-17 2z" fill="#598fb9"/>
    <g v-for="(tree, i) in [[91,141,.7],[136,142,1],[276,139,.88],[309,134,1.3],[229,151,.6]]"
      :key="i" :transform="'translate(' + tree[0] + ' ' + tree[1] + ') scale(' + tree[2] + ')'">
      <path d="M-3 5c-15 3-23-13-14-22-3-7 2-17 9-18 2-20 23-16 22 1 10 5 11 13 6 20C29 0 9 11-3 5" :fill="i % 2 ? '#4c9d83' : '#79b974'"/>
      <path d="M-2-42q9-8 14 7M-15-20q-3-8 5-11" stroke="#a9d88f" stroke-width="4" stroke-linecap="round"/>
      <path d="M1 24V-25m0 20-10-10M1-12l8-8" stroke="#357677" stroke-width="2.2" stroke-linecap="round"/>
    </g>
    <path d="M0 164c55-4 73-15 110-10q46-16 106-4 56-11 104 0v14Z" fill="#69ab83"/>
    <path d="M78 164q82-12 152-4l90-4v8Z" fill="#399383"/>
  </svg>
</template>
