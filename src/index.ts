import type { BodyInit, JavaScriptLoader } from "bun";
import type { FrameMasterPlugin } from "frame-master/plugin";
import { join, relative } from "path";
import { isDev, verboseLog } from "frame-master/utils";
import superJson from "superjson";
import { name, version } from "../package.json";
import { masterRequest } from "frame-master/server/request";

export type customClientParser<ParserObject = unknown> = {
  prefix: string;
  /**
   * The parser function to parse the server Object.
   *
   * @returns the BodyInit or Promise<BodyInit> that will be used as the response body.
   *
   * or return undefined and set the response directly with `masterRequest.setResponse`.
   *
   * @props
   * - `object`: The object to be parsed.
   * - `req`: The masterRequest associated with the dynamic server object call.
   * - `props`: The arguments passed to the dynamic server object function. should be spreaded if it is a function.
   *
   * @example
   * ```ts
   * parser: ({ props, object }) => {
   *   // object is a function
   *  return object(...props);
   * }
   * ```
   */
  parser: (props: {
    /**
     * The object to be parsed.
     */
    object: ParserObject;
    /**
     * The masterRequest associated with the dynamic server object call.
     */
    req: masterRequest;
    /**
     * The arguments passed to the dynamic server object function. should be spreaded if it is a function.
     * @example
     * ```ts
     * parser: ({ props, object }) => {
     *   // object is a function
     *  return object(...props);
     * }
     * ```
     */
    props: [...unknown[], masterRequest];
  }) => BodyInit | Promise<BodyInit> | undefined;
  /**
   * The build parser function to parse the server Object during build time.
   * @param res Response object from the fetch call.
   * @returns the parsed representation of the object. accessible client side. after fetch call.
   */
  buildParser?: (res: Response) => unknown;
};

export type customServerParser<ParserObject = unknown> = {
  prefix: string;
  /**
   * The parser function to parse the server Object.
   *
   * @returns the parsed object.
   *
   * @props
   * - `object`: The object to be parsed.
   * @returns the parsed stirng representation of the object. accessible client side. in a raw format (not string)
   * @example
   * ```tsx
   * parser: ({ object }, filePath) => {
   *   return <div>{object.someValue}</div>;
   * }
   * ```
   */
  parser: (
    object: ParserObject,
    filePath: string,
    object_name: string
  ) => string | Promise<string>;
  /**
   * Enable runtime parsing for this parser.
   *
   * If enabled, the parser will be called on Runtime imports as well.
   *
   * Default: `false`.
   */
  enableRuntimeParsing?: boolean;
};

export type ServerActionsPluginOptions = {
  /**
   * The prefix to identify server Object.
   *
   * Default: `Server`.
   */
  prefix?: string;
  /**
   * The dynamic prefix to identify server Object.
   *
   * If provided, server Objects can be identified with either the `prefix` or the `dynamicPrefix`.
   *
   * `dynamicPrefix` allows for a Server object fetched dynamically.
   *
   * Default: `undefined`.
   */
  dynamicPrefix?: string;
  /**
   * Custom parser for server Objects. Act like dynamicPrefix but with custom parsing logic.
   *
   * - `prefix` is the prefix to identify server Object that needs custom parsing.
   * - `parser` is the function to parse the server Object.
   * - `buildParser` is the function to transform the Server Object in build time. If not provided, `superjson` will be used.
   *  @example```ts
   * (res: Response) => res.text().then(data => require("path/to/my-module.ts").parser(data))
   * ```
   *
   * Default: `undefined`.
   */
  customClientParser?: Array<customClientParser<any>>;
  /**
   * Custom parser for server Objects on server side. Act like prefix but with custom parsing logic.
   */
  customServerParser?: Array<customServerParser<any>>;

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
  const { prefix = "Server" } = params;

  const runtimeParsingIsEnabled =
    params.customServerParser?.some((parser) => parser.enableRuntimeParsing) ??
    false;

  const acceptLoaders: Bun.Loader[] = ["js", "ts", "tsx", "jsx"];
  const cwd = process.cwd();
  return {
    name,
    version,
    requirement: {
      bunVersion: ">=1.3.0",
      frameMasterVersion: ">=3.0.2",
    },
    runtimePlugins: !runtimeParsingIsEnabled
      ? []
      : [
          {
            name: "frame-master-plugin-server-object-runtime",
            setup(runtime) {
              runtime.onLoad(
                { filter: /.*\.(ts|tsx|js|jsx)(\?.*)?$/ },
                async (args) => {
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

                  const moduleKeys = Object.keys(_module);

                  /*
                  const serverObjectExports = moduleKeys.filter((name) =>
                    name.startsWith(prefix)
                  );
                  */

                  const customServerParserExports =
                    params.customServerParser
                      ?.map((parser) => {
                        if (!parser.enableRuntimeParsing) return [];
                        return moduleKeys
                          .filter((name) => name.startsWith(parser.prefix))
                          .map((name) => ({ name, parser }));
                      })
                      .flat() ?? [];

                  if ([...customServerParserExports].length === 0) {
                    return;
                  }

                  const uuid = crypto.randomUUID();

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
                        ...customServerParserExports.map(({ name }) => ({
                          [name]: `__SERVER_CUSTOM_OBJECT_SERVER_${name}__${uuid}`,
                        }))
                      ),
                    },
                  });

                  let result = transpiler.transformSync(fileContent);

                  for (const { name, parser } of customServerParserExports) {
                    const actionId = `__SERVER_CUSTOM_OBJECT_SERVER_${name}__${uuid}`;
                    try {
                      result = result.replace(
                        `"${actionId}"`,
                        await parser.parser(_module[name], args.path, name)
                      );
                    } catch (e) {
                      throw new Error(`Failed to parse "${name}".`, {
                        cause: e as Error,
                      });
                    }
                  }

                  return {
                    contents: [result].join("\n"),
                    loader: "js",
                  };
                }
              );
            },
          },
        ],
    build: {
      beforeBuild() {
        cachedActions.clear();
      },
      buildConfig: {
        plugins: [
          {
            name: "frame-master-plugin-server-actions-build-step",
            setup(build) {
              build.onLoad(
                { filter: /.*\.(ts|tsx|js|jsx)(\?.*)?$/ },
                async (args) => {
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

                  const moduleKeys = Object.keys(_module);

                  const serverObjectExports = moduleKeys.filter((name) =>
                    name.startsWith(prefix)
                  );
                  const serverDynamicExports = params.dynamicPrefix
                    ? moduleKeys.filter((name) =>
                        name.startsWith(params.dynamicPrefix!)
                      )
                    : [];

                  const customClientParserExports =
                    params.customClientParser
                      ?.map((parser) => {
                        return moduleKeys
                          .filter((name) => name.startsWith(parser.prefix))
                          .map((name) => ({ name, parser }));
                      })
                      .flat() ?? [];

                  const customServerParserExports =
                    params.customServerParser
                      ?.map((parser) => {
                        return moduleKeys
                          .filter((name) => name.startsWith(parser.prefix))
                          .map((name) => ({ name, parser }));
                      })
                      .flat() ?? [];

                  if (
                    [
                      ...serverObjectExports,
                      ...serverDynamicExports,
                      ...customClientParserExports,
                      ...customServerParserExports,
                    ].length === 0
                  ) {
                    return;
                  }

                  const uuid = crypto.randomUUID();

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
                          [name]: `__SERVER_OBJECT_${name}__${uuid}`,
                        })),
                        ...serverDynamicExports.map((name) => ({
                          [name]: `__SERVER_DYNAMIC_${name}__${uuid}`,
                        })),
                        ...customClientParserExports.map(({ name }) => ({
                          [name]: `__SERVER_CUSTOM_OBJECT_${name}__${uuid}`,
                        })),
                        ...customServerParserExports.map(({ name }) => ({
                          [name]: `__SERVER_CUSTOM_OBJECT_SERVER_${name}__${uuid}`,
                        }))
                      ),
                    },
                  });

                  let result = transpiler.transformSync(fileContent);

                  for (const { name, parser } of customServerParserExports) {
                    const actionId = `__SERVER_CUSTOM_OBJECT_SERVER_${name}__${uuid}`;
                    try {
                      result = result.replace(
                        `"${actionId}"`,
                        await parser.parser(_module[name], args.path, name)
                      );
                    } catch (e) {
                      throw new Error(`Failed to parse "${name}".`, {
                        cause: e as Error,
                      });
                    }
                  }

                  for (const { name, parser } of customClientParserExports) {
                    const actionId = `__SERVER_CUSTOM_OBJECT_${name}__${uuid}`;
                    cachedActions.set(args.path, {
                      ...(cachedActions.get(args.path) ?? {}),
                      [name]: _module[name] as DynamicServerActionFunction,
                    });
                    try {
                      if (parser.buildParser) {
                        result = result.replace(
                          `"${actionId}"`,
                          `async (...args) => {
                            const handler = ${parser.buildParser.toString()};
                            const res = await fetch("${DynamicServerObjectRoute}${encodeURIComponent(
                            JSON.stringify({ name, path: args.path })
                          )}", { method: "POST", body: require("superjson").stringify(args) })
                          const handlerResult = await handler(res);
                          return handlerResult;
                        }`
                        );
                      } else {
                        result = result.replace(
                          `"${actionId}"`,
                          `(...args) => fetch("${DynamicServerObjectRoute}${encodeURIComponent(
                            JSON.stringify({ name, path: args.path })
                          )}", { method: "POST", body: require("superjson").stringify(args) }).then(res => res.text()).then(data => require("superjson").parse(data))`
                        );
                      }
                    } catch (e) {
                      throw new Error(
                        `Failed to serialize server object "${name}". Make sure it is serializable.`
                      );
                    }
                  }

                  for (const name of serverObjectExports) {
                    const actionObject = _module[name];
                    const actionId = `__SERVER_OBJECT_${name}__${uuid}`;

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
                    const actionId = `__SERVER_DYNAMIC_${name}__${uuid}`;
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
                }
              );
            },
          },
        ],
      },
    },
    router: {
      async request(req) {
        if (
          !params.dynamicPrefix ||
          !req.URL.pathname.startsWith(DynamicServerObjectRoute) ||
          req.isResponseSetted()
        )
          return;

        const encoded = req.URL.pathname.slice(DynamicServerObjectRoute.length);
        const { name, path } = JSON.parse(decodeURIComponent(encoded)) as {
          name: string;
          path: string;
        };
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
          const customParserEntry = params.customClientParser?.find((parser) =>
            name.startsWith(parser.prefix)
          );
          if (customParserEntry) {
            const args = superJson.parse<unknown[]>(
              await req.request.text()
            ) as [...unknown[], masterRequest];
            const result = await customParserEntry.parser({
              object: actionObject,
              req,
              props: args,
            });
            if (result !== undefined) {
              body = result as any;
            } else return;
          } else if (typeof actionObject !== "function")
            throw new Error("[ServerObjectPlugin] Not a function");
          else {
            const args = superJson.parse<unknown[]>(
              await req.request.text()
            ) as [...unknown[], masterRequest];
            const undefinedArgs = actionObject.length - args.length - 1;
            for (let i = 0; i < undefinedArgs; i++) {
              args.push(undefined);
            }
            args.push(req);
            body = superJson.stringify(await actionObject(...args));
          }
        } catch (e) {
          req.setResponse(JSON.stringify({ error: (e as Error).message }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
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
