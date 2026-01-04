import type { JavaScriptLoader } from "bun";
import type { FrameMasterPlugin } from "frame-master/plugin";
import { join, relative } from "path";
import { isDev, verboseLog } from "frame-master/utils";
import superJson from "superjson";
import { name, version } from "../package.json";
import type { masterRequest } from "frame-master/server/request";

export type customParser = {
  preffix: string;
  parser: (data: unknown, req: masterRequest) => unknown;
  buildParser?: (res: Response) => string;
};

export type ServerActionsPluginOptions = {
  /**
   * The prefix to identify server Object.
   *
   * Default: `Server`.
   */
  preffix?: string;
  /**
   * The dynamic prefix to identify server Object.
   *
   * If provided, server Objects can be identified with either the `preffix` or the `dynamicPreffix`.
   *
   * `dynamicPreffix` allows for a Server object fetched dynamically.
   *
   * Default: `undefined`.
   */
  dynamicPreffix?: string;

  /**
   * Custom parser for server Objects. Act like dynamicPreffix but with custom parsing logic.
   *
   * - `preffix` is the prefix to identify server Object that needs custom parsing.
   * - `parser` is the function to parse the server Object.
   * - `buildParser` is the function to transform the Server Object in build time. If not provided, `superjson` will be used.
   *  @example```ts
   * (res: Response) => res.text().then(data => require("path/to/my-module.ts").parser(data))
   * ```
   *
   * Default: `undefined`.
   */
  customParser?: customParser;
  /**
   * The base path to scan for server Objects.
   */
  src?: string;
};

export const DynamicServerObjectRoute = "/__server_object_dynamic/";

type DynamicServerActionFunction = (
  ...args: [...unknown[], masterRequest]
) => unknown;

const cachedActions = new Map<
  string,
  Record<string, DynamicServerActionFunction>
>();

/**
 * Genarate Serialized server object that can be used on the client.
 */
export default function ServerObjectPlugin(
  params: ServerActionsPluginOptions = {}
): FrameMasterPlugin {
  const { preffix = "Server" } = params;

  const acceptLoaders: Bun.Loader[] = ["js", "ts", "tsx", "jsx"];
  const cwd = process.cwd();
  return {
    name,
    version,
    requirement: {
      bunVersion: ">=1.3.0",
      frameMasterVersion: ">=3.0.2",
    },
    build: {
      beforeBuild() {
        cachedActions.clear();
      },
      buildConfig: {
        plugins: [
          {
            name: "frame-master-plugin-server-actions-build-step",
            setup(build) {
              build.onLoad({ filter: /.*\.(ts|tsx|js|jsx)$/ }, async (args) => {
                if (
                  (!args.__chainedLoader &&
                    !acceptLoaders.includes(args.loader)) ||
                  (args.__chainedLoader &&
                    !acceptLoaders.includes(args.__chainedLoader)) ||
                  args.path.startsWith(join(cwd, "node_modules"))
                )
                  return;

                if (params.src) {
                  const relativePath = relative(process.cwd(), args.path);
                  if (!relativePath.startsWith(params.src)) {
                    return;
                  }
                }

                let fileContent: string;
                let _module: Record<string, unknown>;

                try {
                  fileContent =
                    (args.__chainedContents as string | undefined) ??
                    (await Bun.file(args.path).text());
                  _module = await import(
                    args.path + (isDev() ? `?t=${Date.now()}` : "")
                  );
                } catch (e) {
                  verboseLog(
                    "[ServerObjectPlugin] Skip virtual module:",
                    args.path
                  );
                  return;
                }

                const serverObjectExports = Object.keys(_module).filter(
                  (name) => name.startsWith(preffix)
                );
                const serverDynamicExports = params.dynamicPreffix
                  ? Object.keys(_module).filter((name) =>
                      name.startsWith(params.dynamicPreffix!)
                    )
                  : [];

                if (
                  serverObjectExports.length === 0 &&
                  serverDynamicExports.length === 0
                ) {
                  return;
                }

                const transpiler = new Bun.Transpiler({
                  loader:
                    (args.__chainedLoader as
                      | Bun.JavaScriptLoader
                      | undefined) ?? (args.loader as JavaScriptLoader),
                  autoImportJSX: false,
                  treeShaking: false,
                  trimUnusedImports: false,
                  minifyWhitespace: false,
                  jsxOptimizationInline: false,
                  exports: {
                    replace: Object.assign(
                      {},
                      ...serverObjectExports.map((name) => ({
                        [name]: `__SERVER_OBJECT_${name}__`,
                      })),
                      ...serverDynamicExports.map((name) => ({
                        [name]: `__SERVER_DYNAMIC_${name}__`,
                      }))
                    ),
                  },
                });

                let result = transpiler.transformSync(fileContent);

                for (const name of serverObjectExports) {
                  const actionObject = _module[name];
                  const actionId = `__SERVER_OBJECT_${name}__`;

                  try {
                    result = result.replace(
                      `"${actionId}"`,
                      `require("superjson").parse(${JSON.stringify(
                        superJson.stringify(actionObject)
                      )})`
                    );
                  } catch (e) {
                    throw new Error(
                      `Failed to serialize server object "${name}". Make sure it is serializable.`
                    );
                  }
                }
                for (const name of serverDynamicExports) {
                  const actionId = `__SERVER_DYNAMIC_${name}__`;
                  cachedActions.set(args.path, {
                    ...(cachedActions.get(args.path) ?? {}),
                    [name]: _module[name] as DynamicServerActionFunction,
                  });
                  try {
                    result = result.replace(
                      `"${actionId}"`,
                      `(...args) => fetch("${DynamicServerObjectRoute}${encodeURIComponent(
                        JSON.stringify({ name, path: args.path })
                      )}", { method: "POST", body: require("superjson").stringify(args) }).then(res => res.text()).then(data => require("superjson").parse(data))`
                    );
                  } catch (e) {
                    throw new Error(
                      `Failed to serialize server dynamic object "${name}". Make sure it is serializable.`
                    );
                  }
                }

                return {
                  contents: [result].join("\n"),
                  loader: "js",
                };
              });
            },
          },
        ],
      },
    },
    router: {
      async request(req) {
        if (
          !params.dynamicPreffix ||
          !req.URL.pathname.startsWith(DynamicServerObjectRoute) ||
          req.isResponseSetted()
        )
          return;

        const encoded = req.URL.pathname.slice(DynamicServerObjectRoute.length);
        const { name, path } = JSON.parse(decodeURIComponent(encoded));
        const _module = cachedActions.get(path);
        if (!_module) {
          req.setResponse("Not Found", { status: 404 });
          return;
        }
        const actionObject = _module[name] as
          | DynamicServerActionFunction
          | undefined;
        if (!actionObject) {
          req.setResponse("Not Found", { status: 404 });
          return;
        }
        let body: string;
        try {
          if (typeof actionObject !== "function")
            throw new Error("[ServerObjectPlugin] Not a function");
          const args = superJson.parse<unknown[]>(await req.request.text()) as [
            ...unknown[],
            masterRequest
          ];
          const undefinedArgs = actionObject.length - args.length - 1;
          for (let i = 0; i < undefinedArgs; i++) {
            args.push(undefined);
          }
          args.push(req);
          body = superJson.stringify(await actionObject(...args));
        } catch (e) {
          req.setResponse(JSON.stringify({ error: (e as Error).message }), {
            status: 500,
          });
          return;
        }
        req.setResponse(body, {
          status: 200,
          headers: {
            "Content-Type": "application/json",
          },
        });
      },
    },
  };
}
