/**
 * GLSL ES 3.00 shaders and WebGL2 program helpers for the architectural CAD renderer.
 * - Clean warm drafting-paper backdrop (zero atmospheric haze, zero blotches)
 * - Hardware-bilinear cel-stepped overhead cast shadows (sampler2DShadow, 0ms while orbiting)
 * - Pure gouache floors with exact per-triangle boundary edge pooling & multi-deck height hierarchy
 * - Clean 2-band cutaway slabs (zero fake gradient halo, zero vertical self-shadow acne)
 * - 3-tier architectural ink linework: outer/corner ink, interior ramp creases, & slab underside rims
 * - Continuous 4x geometric log-LOD drafting grid with Moire attenuation & pitch fade
 */

export const BACKDROP_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aQuad;
out vec2 vUv;
void main() {
  vUv = aQuad * 0.5 + 0.5;
  gl_Position = vec4(aQuad, 0.9999, 1.0);
}
`;

export const BACKDROP_FS = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
void main() {
  // Crystal-clean warm architectural drafting paper (zero haze, zero blotchy filter)
  vec3 warmPaper = vec3(0.960, 0.938, 0.882);
  vec3 edgePaper = vec3(0.936, 0.908, 0.842);
  vec2 ctr = vUv - 0.5;
  float vig = smoothstep(0.40, 0.96, length(ctr * vec2(1.0, 1.12)));
  vec3 col = mix(warmPaper, edgePaper, vig * 0.45);
  outColor = vec4(col, 1.0);
}
`;

export const SHADOW_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 2) in float aItemId;
uniform mat4 uLightMVP;
uniform sampler2D uItemTex;
void main() {
  int id = int(aItemId + 0.5);
  float visible = texelFetch(uItemTex, ivec2(id, 2), 0).a;
  if (visible < 0.5) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  gl_Position = uLightMVP * vec4(aPos, 1.0);
}
`;

export const SHADOW_FS = `#version 300 es
precision mediump float;
void main() {}
`;

export const FLOOR_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in float aItemId;
layout(location = 3) in vec3 aEdgeDist; // Exact perpendicular distance (m) to open boundary edges
uniform mat4 uMVP;
uniform float uIsSlab;
uniform sampler2D uItemTex;
out vec3 vWorldPos;
out vec3 vNormal;
out vec3 vColor;
out vec3 vStyle;    // x: tint, y: highlight, z: alpha
out vec3 vEdgeDist;
out vec2 vRoomYNorm;
void main() {
  int id = int(aItemId + 0.5);
  vec4 row0 = texelFetch(uItemTex, ivec2(id, 0), 0); // rgb, tint
  vec4 row1 = texelFetch(uItemTex, ivec2(id, 1), 0); // 16-bit packed [roomMinYNorm, roomMaxYNorm]
  vec4 row2 = texelFetch(uItemTex, ivec2(id, 2), 0); // hi, floorAlpha, unused, visible
  if (row2.a < 0.5) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    vWorldPos = aPos;
    vNormal = aNormal;
    vColor = row0.rgb;
    vStyle = vec3(0.0);
    vEdgeDist = vec3(99.0);
    vRoomYNorm = vec2(0.0, 1.0);
    return;
  }
  float rMinN = (row1.r * 255.0 * 256.0 + row1.g * 255.0) / 65535.0;
  float rMaxN = (row1.b * 255.0 * 256.0 + row1.a * 255.0) / 65535.0;
  vWorldPos = aPos;
  vNormal = aNormal;
  vColor = row0.rgb;
  vStyle = vec3(row0.a, row2.r, uIsSlab > 0.5 ? 1.0 : row2.g);
  vEdgeDist = aEdgeDist;
  vRoomYNorm = vec2(rMinN, rMaxN);
  gl_Position = uMVP * vec4(aPos, 1.0);
}
`;

export const FLOOR_FS = `#version 300 es
precision highp float;
in vec3 vWorldPos;
in vec3 vNormal;
in vec3 vColor;
in vec3 vStyle;    // x: tintStrength, y: highlight, z: alpha
in vec3 vEdgeDist; // Exact perpendicular distances (m) to open boundary edges of this triangle
in vec2 vRoomYNorm;
uniform vec3 uViewDir;
uniform float uIsSlab;      // 0 = floor, 1 = topological extruded cutaway slab
uniform vec2 uLayoutY;      // x: minY, y: maxY for multi-deck elevation hierarchy
uniform mat4 uLightMVP;
uniform vec4 uShadowParams; // x: enabled (0 or 1), y: depthBias, z: invShadowSize, w: lightSpanMeters
uniform highp sampler2DShadow uShadowMap;
out vec4 outColor;

// Silky anti-aliased architectural cast shadow using 8-tap rotated Poisson hardware-bilinear PCF
// on a single static high-res shadow map (zero zoom popping, zero blocky staircase teeth, zero muddy blur).
float computeCastShadow(vec3 worldPos) {
  if (uShadowParams.x < 0.5) return 1.0;
  vec4 lc = uLightMVP * vec4(worldPos, 1.0);
  vec3 uv = lc.xyz * 0.5 + 0.5;
  if (uv.x < 0.002 || uv.x > 0.998 || uv.y < 0.002 || uv.y > 0.998 || uv.z > 0.999) {
    return 1.0;
  }
  // Ignore tiny navmesh slope bumps (<1.45m); only true upper overhangs cast crisp deck shadows
  float refZ = uv.z - uShadowParams.y;
  float r = 0.85 * uShadowParams.z;
  float lit = 0.0;
  lit += texture(uShadowMap, vec3(uv.xy + vec2( 0.9239,  0.3827) * r, refZ));
  lit += texture(uShadowMap, vec3(uv.xy + vec2(-0.3827,  0.9239) * r, refZ));
  lit += texture(uShadowMap, vec3(uv.xy + vec2(-0.9239, -0.3827) * r, refZ));
  lit += texture(uShadowMap, vec3(uv.xy + vec2( 0.3827, -0.9239) * r, refZ));
  lit += texture(uShadowMap, vec3(uv.xy + vec2( 0.4243, -0.4243) * r, refZ));
  lit += texture(uShadowMap, vec3(uv.xy + vec2(-0.4243,  0.4243) * r, refZ));
  lit += texture(uShadowMap, vec3(uv.xy + vec2( 0.4243,  0.4243) * r, refZ));
  lit += texture(uShadowMap, vec3(uv.xy + vec2(-0.4243, -0.4243) * r, refZ));
  lit *= 0.125;
  return smoothstep(0.18, 0.82, lit);
}

void main() {
  vec3 tealHi = vec3(0.14, 0.68, 0.63);
  vec3 V = normalize(uViewDir);
  vec3 keyDir = normalize(vec3(0.32, 0.88, 0.35));

  // Subtle global height harmony (keeps flat rooms & connectors true to palette)
  // paired with per-room downward depth darkening inside multi-deck rooms (Park, Amphi, Brig)
  float ySpan = max(5.0, uLayoutY.y - uLayoutY.x);
  float globalElev = clamp((vWorldPos.y - uLayoutY.x) / ySpan, 0.0, 1.0);
  float roomMinY = mix(uLayoutY.x, uLayoutY.y, vRoomYNorm.x);
  float roomMaxY = mix(uLayoutY.x, uLayoutY.y, vRoomYNorm.y);
  float roomSpan = max(0.0, roomMaxY - roomMinY);
  float localElev = clamp((vWorldPos.y - roomMinY) / max(4.0, roomSpan), 0.0, 1.0);
  float multiDeck = smoothstep(2.5, 7.0, roomSpan);

  vec3 globalTint = mix(vec3(0.92, 0.94, 0.97), vec3(1.03, 1.02, 1.00), globalElev);
  float pitDepth = (1.0 - localElev) * multiDeck;
  vec3 depthTint = mix(vec3(1.0), vec3(0.75, 0.80, 0.89), pitDepth * 0.88);
  vec3 elevTint = globalTint * depthTint;

  // Pure clean architectural gouache albedo
  vec3 basePaper = vec3(0.910, 0.882, 0.826);
  vec3 albedo = mix(basePaper, vColor, clamp(vStyle.x, 0.0, 0.88)) * elevTint;

  vec3 col;
  if (uIsSlab > 0.5) {
    // Crisp 2-band architectural cutaway side wall:
    // - Zero fake gradient topInk/topBevel halo (real GL_LINES ink borders & corner creases sit cleanly on top)
    // - Zero grazing-angle shadow map acne on vertical walls
    float bottomFrac = clamp(vNormal.y, 0.0, 1.0);
    vec3 horizN = vec3(vNormal.x, 0.0, vNormal.z);
    float hLen = length(horizN);
    vec3 N = hLen > 1e-4 ? (horizN / hLen) : vec3(0.0, 0.0, 1.0);

    vec3 sideKey = normalize(vec3(0.62, 0.30, 0.72));
    float sideNdl = max(dot(N, sideKey), 0.0);
    float sideBand = smoothstep(0.26, 0.36, sideNdl);

    vec3 shadowSide = albedo * vec3(0.56, 0.60, 0.69);
    vec3 litSide    = albedo * vec3(0.83, 0.83, 0.85);
    vec3 slabCol    = mix(shadowSide, litSide, sideBand);
    // Clean, subtle top-to-bottom architectural cutaway shading
    slabCol *= mix(1.02, 0.84, bottomFrac);

    col = mix(slabCol, tealHi, vStyle.y * 0.24);
  } else {
    vec3 N = normalize(vNormal);
    if (dot(N, V) < 0.0) N = -N;
    float slopeContrast = 1.0 - abs(N.y);
    float NdotL = max(dot(N, keyDir), 0.0);

    // Clean directional ramp/slope shading (flat floors stay 100% uniform, zero Gouraud dents)
    float slopeLit = smoothstep(0.26, 0.88, NdotL);
    vec3 baseCol = albedo * mix(vec3(0.83, 0.85, 0.91), vec3(1.03, 1.02, 0.98), slopeLit);

    // Handcrafted architectural Copic/gouache edge pooling + crisp sunlit paper rim along outer ledges
    float edgeM = min(vEdgeDist.x, min(vEdgeDist.y, vEdgeDist.z));
    float edgeFw = max(fwidth(edgeM), 0.004);
    // Fade smoothly when zoomed far out so distant miniature rooms never alias
    float rimVis = 1.0 - smoothstep(0.18, 0.65, edgeFw);
    // Subtle richer pigment pooling right inside the ink outline (0..0.52m)
    float poolBand = (1.0 - smoothstep(0.08, 0.52, edgeM)) * rimVis;
    baseCol *= mix(vec3(1.0), vec3(0.925, 0.935, 0.960), poolBand * 0.72);
    // Crisp razor-thin sunlit paper bevel catchlight right next to the ink line (0.04..0.18m)
    float lipBand = (1.0 - smoothstep(0.04, 0.19, edgeM)) * smoothstep(0.0, 0.05, edgeM) * rimVis;
    baseCol += vec3(0.048, 0.046, 0.040) * lipBand;

    // Crisp graphic cel cast shadow from overhanging upper decks
    float shadowLit = computeCastShadow(vWorldPos);
    vec3 shadowTint = mix(vec3(0.74, 0.78, 0.87), vec3(1.0), shadowLit);
    col = baseCol * shadowTint;

    // Subtle crisp sheen on sloped ramps while orbiting
    vec3 H = normalize(keyDir + V);
    float NdotH = max(dot(N, H), 0.0);
    float celSpec = smoothstep(0.84, 0.95, NdotH) * NdotL * shadowLit * slopeContrast;
    col += vec3(0.08, 0.076, 0.068) * celSpec;

    // Clean highlight on hover/selection
    col = mix(col, vec3(0.99, 0.99, 0.97), vStyle.y * 0.24);
  }

  outColor = vec4(clamp(col, 0.0, 1.0), vStyle.z);
}
`;

export const LINE_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 1) in float aItemId;
uniform mat4 uMVP;
uniform float uLineMode;  // 0 = primary/detail/corner ink, 2 = slab underside rims
uniform float uLineAlpha; // Zoom-adaptive ink weight to prevent far-view ink collisions
uniform sampler2D uItemTex;
out vec4 vColor;
void main() {
  int id = int(aItemId + 0.5);
  vec4 row2 = texelFetch(uItemTex, ivec2(id, 2), 0); // hi, floorAlpha, unused, visible
  if (row2.a < 0.5) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    vColor = vec4(0.0);
    return;
  }
  if (uLineMode > 1.5) {
    // Crisp dark slab underside rim for ground separation
    vColor = vec4(0.145, 0.120, 0.100, uLineAlpha);
  } else {
    // Primary archival technical ink outline (shifts to vivid teal-ink when selected)
    float hi = row2.r;
    vec3 inkRgb = hi > 0.7 ? vec3(0.06, 0.45, 0.42) : vec3(0.135, 0.112, 0.094);
    float a = hi > 0.7 ? max(uLineAlpha, 0.94) : uLineAlpha;
    vColor = vec4(inkRgb, a);
  }
  gl_Position = uMVP * vec4(aPos, 1.0);
}
`;

export const LINE_FS = `#version 300 es
precision highp float;
in vec4 vColor;
out vec4 outColor;
void main() {
  outColor = vColor;
}
`;

export const GRID_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aQuad;
uniform mat4 uMVP;
uniform vec3 uOrigin;
uniform float uExtent;
out vec3 vWorldPos;
out vec2 vNdc;
void main() {
  vec3 p = vec3(uOrigin.x + aQuad.x * uExtent, uOrigin.y, uOrigin.z + aQuad.y * uExtent);
  vWorldPos = p;
  vec4 clip = uMVP * vec4(p, 1.0);
  vNdc = clip.xy;
  gl_Position = clip;
}
`;

export const GRID_FS = `#version 300 es
precision highp float;
in vec3 vWorldPos;
in vec2 vNdc;
uniform vec3 uOrigin;
uniform vec4 uGridLod;    // x: s0 (fine), y: s1 (mid = 4*s0), z: s2 (coarse = 16*s0), w: frac [0..1]
uniform float uFadeRadius;
uniform float uAlphaScale;
out vec4 outColor;

// Pristine anti-aliased grid line with grazing-angle Moire attenuation
float gridLine(vec2 coord, float stepSize, float linePx) {
  vec2 p = coord / stepSize;
  vec2 fw = max(fwidth(p), vec2(1e-5));
  vec2 d = abs(fract(p - 0.5) - 0.5);
  vec2 px = d / fw;
  float halfW = linePx * 0.5;
  vec2 line = 1.0 - smoothstep(halfW - 0.45, halfW + 0.55, px);
  vec2 atten = 1.0 - smoothstep(0.20, 0.50, fw);
  line *= atten;
  return max(line.x, line.y);
}

// Constant-pixel-size architectural '+' registration ticks at major intersections
float crossTick(vec2 coord, float stepSize) {
  vec2 p = coord / stepSize;
  vec2 fw = max(fwidth(p), vec2(1e-5));
  vec2 d = abs(fract(p + 0.5) - 0.5);
  vec2 px = d / fw;
  vec2 atten = 1.0 - smoothstep(0.10, 0.26, fw);
  float armLen = 4.8;
  float armX = (1.0 - smoothstep(0.15, 1.15, px.y)) * (1.0 - smoothstep(armLen - 0.7, armLen + 0.7, px.x));
  float armY = (1.0 - smoothstep(0.15, 1.15, px.x)) * (1.0 - smoothstep(armLen - 0.7, armLen + 0.7, px.y));
  return max(armX, armY) * atten.x * atten.y;
}

void main() {
  float s0 = uGridLod.x;
  float s1 = uGridLod.y;
  float s2 = uGridLod.z;
  float frac = uGridLod.w;
  float t = smoothstep(0.0, 1.0, frac);

  const float W_MINOR = 0.095;
  const float W_MAJOR = 0.185;
  const float W_CROSS = 0.36;

  float g0 = gridLine(vWorldPos.xz, s0, 0.95) * mix(W_MINOR, 0.0, t);
  float g1 = gridLine(vWorldPos.xz, s1, mix(1.22, 0.95, t)) * mix(W_MAJOR, W_MINOR, t);
  float g2 = gridLine(vWorldPos.xz, s2, 1.22) * mix(0.0, W_MAJOR, t);

  float c1 = crossTick(vWorldPos.xz, s1) * mix(W_CROSS, 0.0, smoothstep(0.0, 0.85, frac));
  float c2 = crossTick(vWorldPos.xz, s2) * mix(0.0, W_CROSS, smoothstep(0.15, 1.0, frac));

  float lineAlpha = max(max(g0, g1), g2);
  float alpha = max(lineAlpha, max(c1, c2));

  float dist = length(vWorldPos.xz - uOrigin.xz);
  float worldFade = 1.0 - smoothstep(uFadeRadius * 0.55, uFadeRadius, dist);
  float edgeFade = 1.0 - smoothstep(0.92, 1.28, length(vNdc * vec2(0.86, 0.94))) * 0.28;

  alpha *= worldFade * edgeFade * uAlphaScale;
  if (alpha < 0.002) discard;
  outColor = vec4(vec3(0.32, 0.29, 0.25), alpha);
}
`;

export function compileShader(gl, type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(sh);
    gl.deleteShader(sh);
    throw new Error(`Shader compile failed: ${info}`);
  }
  return sh;
}

export function createProgram(gl, vsSrc, fsSrc) {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(prog);
    gl.deleteProgram(prog);
    throw new Error(`Program link failed: ${info}`);
  }
  return prog;
}
