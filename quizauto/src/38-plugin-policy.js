(() => {
  'use strict';

  const QA = window.QuizAutomation;
  const U = QA.util;

  class PluginPolicy {
    constructor(options) {
      this.config = U.deepMerge({
        allowElevated: false,
        allowedPlugins: [],
        allowStop: true
      }, options || {});
    }

    inspect(plugin, options) {
      const opts = options || {};
      const name = (plugin && plugin.name) || (typeof plugin === 'string' ? plugin : 'anonymous');
      const allowed = this.config.allowedPlugins || [];
      if (allowed.length && allowed.indexOf(name) === -1) {
        throw new Error('pluginPolicy: plugin "' + name + '" is not in allowedPlugins');
      }

      const capabilities = (plugin && plugin.capabilities) || opts.capabilities || ['events'];
      const wantsElevated = !!(opts.elevated || (plugin && plugin.elevated) || capabilities.indexOf('core') !== -1);
      if (wantsElevated && !this.config.allowElevated) {
        throw new Error('pluginPolicy: plugin "' + name + '" requested elevated access but allowElevated=false');
      }

      return {
        name: name,
        elevated: wantsElevated,
        capabilities: wantsElevated ? ['core'] : ['events']
      };
    }

    restrict(engine, decision) {
      if (decision.elevated) return engine;
      const policy = this;

      return new Proxy({}, {
        get(target, prop) {
          if (prop === 'config') return Object.freeze(Object.assign({}, engine.config));
          if (prop === 'on' || prop === 'off') return engine[prop].bind(engine);
          if (prop === 'status') return () => engine.status();
          if (prop === 'report') return () => engine.report();
          if (prop === 'log') return (...args) => engine.log(args.join(' '));
          if (prop === 'stop') {
            if (!policy.config.allowStop) throw new Error('pluginPolicy: stop is disabled for plugins');
            return reason => engine.stop(reason || 'plugin stop');
          }
          throw new Error('pluginPolicy: "' + String(prop) + '" is not available in events-only mode');
        },
        set() {
          throw new Error('pluginPolicy: plugins may not mutate engine in events-only mode');
        },
        defineProperty() {
          throw new Error('pluginPolicy: plugins may not define engine properties in events-only mode');
        },
        deleteProperty() {
          throw new Error('pluginPolicy: plugins may not delete engine properties in events-only mode');
        }
      });
    }
  }

  QA.PluginPolicy = PluginPolicy;
})();
