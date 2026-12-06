import type { ConfigurationModel } from '../../../../src/core/configuration-contract.js';
import * as core from '../../../../src/core/configuration-xml.js';
import { createConfigurationWriter, loadConfigurationFile as load } from '../../../../src/core/configuration-file.js';
import coreModel from '../../../../src/core/configuration-model.js';
import nfoModel from '../../../../plugins/nfo/configuration-model.json' with { type:'json' };
import tmdbModel from '../../../../plugins/tmdb/configuration-model.json' with { type:'json' };

const models: Record<string, ConfigurationModel> = { nfo: nfoModel, tmdb: tmdbModel };
const reader = (root: string) => models[root] ? core.createConfigurationReader(models[root]) : core;
export const parseConfigurationXml = (bytes: ArrayLike<number>,root: string,options?: Parameters<typeof core.parseConfigurationXml>[2]) => reader(root).parseConfigurationXml(bytes,root,options);
export const readConfigurationDocument = (bytes: ArrayLike<number>,root: string,options?: Parameters<typeof core.parseConfigurationXml>[2]) => reader(root).readConfigurationDocument(bytes,root,options);
export const defaultConfiguration = (root: string,options?: Parameters<typeof core.parseConfigurationXml>[2]) => reader(root).defaultConfiguration(root,options);
export const loadConfigurationFile = <Options extends object>(filename: string,root: string,options?: Options) => load(filename,root,{...options,
  reader:reader(root), serialize:createConfigurationWriter(models[root] ?? coreModel) });
export const model: ConfigurationModel = { ...coreModel, roots:{...coreModel.roots,...nfoModel.roots,...tmdbModel.roots},
  definitions:{...coreModel.definitions,...nfoModel.definitions,...tmdbModel.definitions} };
