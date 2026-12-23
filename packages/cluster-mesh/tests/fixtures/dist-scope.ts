/** The exact bytes of dist/package.json. A change here changes what every bundler keeps: see scripts/dist-scope.mjs. */
export const DIST_SCOPE = '{"type":"module","sideEffects":["./modules/topology.js","./modules/topology-guard.js",'
  + '"./modules/topology-guard-gateway.js","./modules/topology-guard-llm-mesh.js","./integrations/**",'
  + '"./workspace-store/index.js","./loaders/**","./compose/**"]}';
