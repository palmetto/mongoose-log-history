import mongoose, {
  Document,
  Query,
  Model,
  Types,
  isValidObjectId,
  QueryFilter,
  ProjectionType,
  QueryOptions,
} from 'mongoose';
import {
  PluginOptions,
  TrackedField,
  Logger,
  SaveLogHistoryParams,
  BatchLogEntryParams,
  ExtractUserParams,
  LogHistoryModel,
  LogHistoryEntry,
  FieldLog,
  ChangeType,
  BuildLogEntryParams,
  MaskedFields,
  LogHistorySaver,
  LogHistoryPlugin,
  LogHistoryDocument,
} from './types';
import { getLogHistoryModel } from './schema';
import { getTrackedChanges, extractLogContext } from './change-tracking';
import { compressObject, decompressObject } from './compression';
import {
  getValueByPath,
  arrayToKeyMap,
  isEqual,
  validatePluginOptions,
  deepClone,
  mergeMaskedFields,
  toPlainObject,
} from './utils';
import { saveLogHistories } from './saver';

/**
 * Build a log entry object compatible with the plugin's log schema.
 * This function creates a standardized log entry that can be saved to the database.
 * Supports both object parameters (new API) and positional parameters (legacy API).
 *
 * @example
 * // Object-based API (recommended for TypeScript)
 * const logEntry = buildLogEntry({
 *   model_id: new Types.ObjectId(),
 *   model_name: 'User',
 *   change_type: 'update',
 *   logs: changes,
 *   created_by: 'admin',
 *   saveWholeDoc: true
 * });
 *
 * @example
 * // Legacy positional API (for backward compatibility)
 * const logEntry = buildLogEntry(
 *   new Types.ObjectId(),
 *   'User',
 *   'update',
 *   changes,
 *   'admin',
 *   originalDoc,
 *   updatedDoc,
 *   context,
 *   true
 * );
 *
 * @param paramsOrModelId - Either a BuildLogEntryParams object (new API) or model_id (legacy API)
 * @param model_name - The model name (legacy API only)
 * @param change_type - The type of change (legacy API only)
 * @param logs - Array of field-level changes (legacy API only)
 * @param created_by - User who made the change (legacy API only)
 * @param original_doc - Original document state (legacy API only)
 * @param updated_doc - Updated document state (legacy API only)
 * @param context - Additional context data (legacy API only)
 * @param saveWholeDoc - Whether to save complete documents (legacy API only)
 * @param compressDocs - Whether to compress saved documents (legacy API only)
 * @returns A complete log entry object ready for database insertion
 */
export function buildLogEntry(
  model_id: string | number | Types.ObjectId,
  model_name: string,
  change_type: ChangeType,
  logs: FieldLog[],
  created_by?: unknown,
  original_doc?: unknown,
  updated_doc?: unknown,
  context?: Record<string, unknown>,
  saveWholeDoc?: boolean,
  compressDocs?: boolean,
  maskedFields?: MaskedFields
): LogHistoryEntry;
export function buildLogEntry(params: BuildLogEntryParams): LogHistoryEntry;
export function buildLogEntry(
  paramsOrModelId: BuildLogEntryParams | string | number | Types.ObjectId,
  model_name?: string,
  change_type?: ChangeType,
  logs?: FieldLog[],
  created_by?: unknown,
  original_doc?: unknown,
  updated_doc?: unknown,
  context?: Record<string, unknown>,
  saveWholeDoc?: boolean,
  compressDocs?: boolean,
  maskedFields?: MaskedFields
): LogHistoryEntry {
  let params: BuildLogEntryParams;

  if (typeof paramsOrModelId === 'object' && paramsOrModelId && 'model_id' in paramsOrModelId) {
    // New object-based API
    params = paramsOrModelId as BuildLogEntryParams;
  } else {
    // Legacy positional parameters API
    params = {
      model_id: paramsOrModelId as string | number | Types.ObjectId,
      model_name: model_name!,
      change_type: change_type!,
      logs: logs!,
      created_by,
      original_doc,
      updated_doc,
      context,
      saveWholeDoc: saveWholeDoc || false,
      compressDocs: compressDocs || false,
      maskedFields: maskedFields || undefined,
    };
  }

  const {
    model_id,
    model_name: modelName,
    change_type: changeType,
    logs: fieldLogs,
    created_by: createdBy,
    original_doc: originalDoc = null,
    updated_doc: updatedDoc = null,
    context: contextData = null,
    saveWholeDoc: saveWholeDocument = false,
    compressDocs: compressDocuments = false,
    maskedFields: masks,
  } = params;

  const entry: LogHistoryEntry = {
    model: modelName,
    model_id,
    change_type: changeType,
    logs: fieldLogs,
    created_by: createdBy,
    is_deleted: false,
    created_at: new Date(),
  };

  if (contextData) {
    entry.context = contextData;
  }

  if (saveWholeDocument) {
    entry.original_doc = originalDoc
      ? compressDocuments
        ? compressObject(masks ? deepClone(originalDoc, masks) : originalDoc)
        : deepClone(originalDoc, masks)
      : null;

    entry.updated_doc = updatedDoc
      ? compressDocuments
        ? compressObject(masks ? deepClone(updatedDoc, masks) : updatedDoc)
        : deepClone(updatedDoc, masks)
      : null;
  }

  return entry;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Main plugin class that handles all change logging functionality.
 * This class encapsulates all the logic for tracking document changes
 * and provides a clean interface for the Mongoose plugin system.
 */
export class ChangeLogPlugin implements LogHistoryPlugin {
  public readonly modelName: string;
  public readonly modelKeyId: string;
  public readonly trackedFields: TrackedField[];
  public readonly selectTrackedFields: string;
  public readonly contextFields: string[];
  public readonly softDelete: ((value: Record<string, unknown>) => boolean) | null;
  public readonly singleCollection: boolean;
  public readonly saveWholeDoc: boolean;
  public readonly maxBatchLog: number;
  public readonly batchSize: number;
  public readonly logger: Logger;
  public readonly userField: string;
  public readonly compressDocs: boolean;
  public readonly maskedFields?: MaskedFields;
  public readonly logHistorySaver: LogHistorySaver;
  public readonly trackBulkWrite: boolean;
  private readonly allowAccessToLogHistory: boolean;

  constructor(options: PluginOptions & { modelName: string }) {
    validatePluginOptions(options);

    this.modelName = options.modelName;
    this.modelKeyId = options.modelKeyId ?? '_id';
    this.trackedFields = options.trackedFields ?? [];
    this.contextFields = options.contextFields ?? [];
    if (options.softDelete) {
      if (typeof options.softDelete === 'function') {
        this.softDelete = options.softDelete;
      } else {
        const softDelete = options.softDelete;

        this.softDelete = (doc: Record<string, unknown>) => getValueByPath(doc, softDelete.field) === softDelete.value;
      }
    } else {
      this.softDelete = null;
    }
    this.singleCollection = options.singleCollection === true;
    this.saveWholeDoc = options.saveWholeDoc === true;
    this.maxBatchLog = options.maxBatchLog ?? 1000;
    this.batchSize = options.batchSize ?? 100;
    this.logger = options.logger ?? console;
    this.userField = options.userField ?? 'created_by';
    this.compressDocs = options.compressDocs === true;
    this.selectTrackedFields = [...new Set(this.trackedFields.map((f) => f.value.split('.')[0]))].join(' ');
    this.maskedFields = mergeMaskedFields(this.trackedFields, options.maskedFields);
    this.logHistorySaver = options.logHistorySaver ?? saveLogHistories;
    this.allowAccessToLogHistory = !options.logHistorySaver;
    this.trackBulkWrite = options.trackBulkWrite === true;
  }

  /**
   * Get the log history model for the current plugin instance.
   * @returns The log history model for this plugin configuration.
   */
  public getLogHistoryModelPlugin(): LogHistoryModel {
    if (this.allowAccessToLogHistory) {
      return getLogHistoryModel(this.modelName, this.singleCollection);
    } else {
      throw new Error('Custom logHistorySaver functions must handle model retrieval internally.');
    }
  }

  /**
   * Extract user info from context or document, with fallbacks to common user fields.
   * This method provides flexible user extraction with multiple fallback strategies.
   *
   * @param params - Parameters containing document, context, and user field configuration.
   * @returns The extracted user info, or null if none found.
   */
  private extractUser(params: ExtractUserParams): unknown {
    const { doc, context, userField } = params;

    if (context && userField) {
      const userFromContext = getValueByPath(context, userField);
      if (userFromContext !== undefined && userFromContext !== null) {
        return userFromContext;
      }
    }

    if (doc && userField) {
      const userFromDoc = getValueByPath(doc, userField);
      if (userFromDoc !== undefined && userFromDoc !== null) {
        return userFromDoc;
      }
    }

    if (doc) {
      const fallbackFields = ['created_by', 'updated_by', 'modified_by', 'user_id', 'userId'];
      for (const field of fallbackFields) {
        const userValue = getValueByPath(doc, field);
        if (userValue !== undefined && userValue !== null) {
          return userValue;
        }
      }
    }

    return null;
  }

  /**
   * Simulate $addToSet update operator for arrays.
   * This ensures accurate change tracking for MongoDB array operations.
   *
   * @param originalArr - The original array.
   * @param addArr - The value(s) to add.
   * @param arrayKey - The key for custom-key arrays.
   * @returns The updated array after simulation.
   */
  private simulateAddToSet(
    originalArr: unknown[] | null | undefined,
    addArr: unknown[] | unknown,
    arrayKey?: string
  ): unknown[] {
    if (!Array.isArray(originalArr)) {
      originalArr = [];
    }
    const toAdd: unknown[] = Array.isArray(addArr) ? addArr : [addArr];
    const result = [...originalArr];
    if (arrayKey) {
      const map = arrayToKeyMap(originalArr as Record<string, unknown>[], arrayKey);
      for (const item of toAdd) {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          const obj = item as Record<string, unknown>;
          const key = (obj as Record<string, unknown>)[arrayKey];
          if (!map[key as string]) {
            result.push(item);
            map[key as string] = obj;
          }
        }
      }
    } else {
      for (const item of toAdd) {
        if (!result.some((x) => isEqual(x, item))) {
          result.push(item);
        }
      }
    }
    return result;
  }

  /**
   * Simulate $pull update operator for arrays.
   * Removes elements matching the query criteria.
   *
   * @param originalArr - The original array.
   * @param pullQuery - The value or query object to match for removal.
   * @returns The updated array after simulation.
   */
  private simulatePull(originalArr: unknown[] | null | undefined, pullQuery: unknown): unknown[] {
    if (!Array.isArray(originalArr)) {
      return [];
    }

    if (typeof pullQuery !== 'object' || Array.isArray(pullQuery) || pullQuery === null) {
      return originalArr.filter((item) => !isEqual(item, pullQuery));
    }

    const queryObj = pullQuery as Record<string, unknown>;
    const queryKeys = Object.keys(queryObj);

    return originalArr.filter((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return true;
      }

      const itemObj = item as Record<string, unknown>;

      for (const key of queryKeys) {
        if (!isEqual(itemObj[key], queryObj[key])) {
          return true;
        }
      }

      return false;
    });
  }

  /**
   * Simulate $pullAll update operator for arrays.
   * Removes all occurrences of specified values.
   *
   * @param originalArr - The original array.
   * @param pullAllArr - The values to remove.
   * @returns The updated array after simulation.
   */
  private simulatePullAll(originalArr: unknown[] | null | undefined, pullAllArr: unknown[] | unknown): unknown[] {
    if (!Array.isArray(originalArr)) {
      return [];
    }

    const valuesToRemove = Array.isArray(pullAllArr) ? pullAllArr : [pullAllArr];

    return originalArr.filter((item) => !valuesToRemove.some((valueToRemove) => isEqual(item, valueToRemove)));
  }

  /**
   * Extract the updated fields from a MongoDB update object and the original document.
   * This method simulates all MongoDB update operators to predict the final document state.
   *
   * @param update - The MongoDB update object with operators.
   * @param originalDoc - The original document state.
   * @returns The simulated updated fields.
   */
  private extractUpdateFields(
    update: Record<string, unknown> | null | undefined,
    originalDoc: Record<string, unknown> | null | undefined
  ): Record<string, unknown> {
    const fields: Record<string, unknown> = {};

    if (!update) {
      return fields;
    }

    // Handle direct field assignments (non-operator updates)
    Object.keys(update).forEach((key) => {
      if (!key.startsWith('$')) {
        fields[key] = update[key];
      }
    });

    // Handle $set operator
    if (update.$set && typeof update.$set === 'object') {
      Object.assign(fields, update.$set);
    }

    // Handle $setOnInsert operator
    if (update.$setOnInsert && typeof update.$setOnInsert === 'object') {
      Object.assign(fields, update.$setOnInsert);
    }

    // Handle $unset operator
    if (update.$unset && typeof update.$unset === 'object') {
      Object.keys(update.$unset as Record<string, unknown>).forEach((key) => {
        fields[key] = undefined;
      });
    }

    for (const field of this.trackedFields) {
      const fieldName = field.value;
      const arrayKey = field.arrayKey;

      // Handle $addToSet operator
      if (update.$addToSet && typeof update.$addToSet === 'object') {
        const addToSetOp = update.$addToSet as Record<string, unknown>;
        if (addToSetOp[fieldName]) {
          const originalArr = getValueByPath(originalDoc, fieldName) as unknown[] | undefined;
          const addToSetValue = addToSetOp[fieldName] as unknown;

          const isEachOperation =
            addToSetValue &&
            typeof addToSetValue === 'object' &&
            !Array.isArray(addToSetValue) &&
            '$each' in (addToSetValue as Record<string, unknown>);

          const addArr = isEachOperation ? (addToSetValue as { $each: unknown[] }).$each : [addToSetValue];

          fields[fieldName] = this.simulateAddToSet(originalArr, addArr, arrayKey);
        }
      }

      // Handle $push operator
      if (update.$push && typeof update.$push === 'object') {
        const pushOp = update.$push as Record<string, unknown>;
        if (pushOp[fieldName]) {
          const originalArr = (getValueByPath(originalDoc, fieldName) as unknown[] | undefined) ?? [];
          const pushValue = pushOp[fieldName] as unknown;

          const isEachOperation =
            pushValue &&
            typeof pushValue === 'object' &&
            !Array.isArray(pushValue) &&
            '$each' in (pushValue as Record<string, unknown>);

          const pushArr = isEachOperation ? (pushValue as { $each: unknown[] }).$each : [pushValue];

          fields[fieldName] = (originalArr as unknown[]).concat(pushArr);
        }
      }

      // Handle $pull operator
      if (update.$pull && typeof update.$pull === 'object') {
        const pullOp = update.$pull as Record<string, unknown>;
        if (pullOp[fieldName]) {
          const originalArr = getValueByPath(originalDoc, fieldName) as unknown[] | undefined;
          const pullQuery = pullOp[fieldName];
          fields[fieldName] = this.simulatePull(originalArr, pullQuery);
        }
      }

      // Handle $pullAll operator
      if (update.$pullAll && typeof update.$pullAll === 'object') {
        const pullAllOp = update.$pullAll as Record<string, unknown>;
        if (pullAllOp[fieldName]) {
          const originalArr = getValueByPath(originalDoc, fieldName) as unknown[] | undefined;
          const pullAllArr = pullAllOp[fieldName];
          fields[fieldName] = this.simulatePullAll(originalArr, pullAllArr);
        }
      }

      // Handle $pop operator
      if (update.$pop && typeof update.$pop === 'object') {
        const popOp = update.$pop as Record<string, unknown>;
        if (popOp[fieldName] !== undefined) {
          const originalArr = (getValueByPath(originalDoc, fieldName) as unknown[] | undefined) ?? [];
          const popVal = popOp[fieldName] as number;

          if (popVal === 1) {
            fields[fieldName] = originalArr.slice(0, -1);
          } else if (popVal === -1) {
            fields[fieldName] = originalArr.slice(1);
          } else {
            fields[fieldName] = originalArr;
          }
        }
      }

      // Handle $inc operator
      if (update.$inc && typeof update.$inc === 'object') {
        const incOp = update.$inc as Record<string, unknown>;
        if (incOp[fieldName] !== undefined) {
          const originalValue = (getValueByPath(originalDoc, fieldName) as number) || 0;
          const incValue = incOp[fieldName] as number;
          fields[fieldName] = originalValue + incValue;
        }
      }

      // Handle $mul operator
      if (update.$mul && typeof update.$mul === 'object') {
        const mulOp = update.$mul as Record<string, unknown>;
        if (mulOp[fieldName] !== undefined) {
          const originalValue = (getValueByPath(originalDoc, fieldName) as number) || 0;
          const mulValue = mulOp[fieldName] as number;
          fields[fieldName] = originalValue * mulValue;
        }
      }

      // Handle $min operator
      if (update.$min && typeof update.$min === 'object') {
        const minOp = update.$min as Record<string, unknown>;
        if (minOp[fieldName] !== undefined) {
          const originalValue = getValueByPath(originalDoc, fieldName) as number;
          const minValue = minOp[fieldName] as number;
          fields[fieldName] = originalValue === undefined ? minValue : Math.min(originalValue, minValue);
        }
      }

      // Handle $max operator
      if (update.$max && typeof update.$max === 'object') {
        const maxOp = update.$max as Record<string, unknown>;
        if (maxOp[fieldName] !== undefined) {
          const originalValue = getValueByPath(originalDoc, fieldName) as number;
          const maxValue = maxOp[fieldName] as number;
          fields[fieldName] = originalValue === undefined ? maxValue : Math.max(originalValue, maxValue);
        }
      }
    }

    return fields;
  }

  /**
   * Save a single log history entry to the database.
   * This method handles the creation and saving of individual log entries.
   *
   * @param params - Parameters for saving the log history entry.
   */
  private async saveLogHistory(params: SaveLogHistoryParams): Promise<void> {
    const { modelId, originalData, updatedData, changeType = 'update', user = null } = params;

    let changes: FieldLog[] = [];
    let context: Record<string, unknown> | undefined;

    if (changeType === 'update') {
      changes = getTrackedChanges(
        originalData as Record<string, unknown>,
        updatedData as Record<string, unknown>,
        this.trackedFields,
        this.maskedFields
      );

      if (changes.length === 0) {
        return;
      }
    } else {
      context = extractLogContext(
        this.contextFields,
        originalData as Record<string, unknown>,
        updatedData as Record<string, unknown>,
        null,
        null,
        this.maskedFields
      );
    }

    try {
      const logEntry = buildLogEntry({
        model_id: modelId,
        model_name: this.modelName,
        change_type: changeType,
        logs: changes,
        created_by: user,
        original_doc: originalData,
        updated_doc: updatedData,
        context,
        saveWholeDoc: this.saveWholeDoc,
        compressDocs: this.compressDocs,
        maskedFields: this.maskedFields,
      });

      await this.logHistorySaver(this, [logEntry]);
    } catch (err) {
      this.logger.error(
        err as Error,
        `[pluginLogHistory: saveLogHistory] Failed to write log history. Model: ${this.modelName}. ID: ${modelId}.`
      );
    }
  }

  /**
   * Save multiple log history entries in a batch operation.
   * This method is optimized for bulk operations and uses MongoDB's bulkWrite for efficiency.
   *
   * @param logEntriesData - Array of log entry parameter objects.
   */
  private async saveLogHistoryBatch(logEntriesData: BatchLogEntryParams[]): Promise<void> {
    const histories = logEntriesData
      .map((params) => {
        let changes: FieldLog[] = [];
        let context: Record<string, unknown> | undefined;

        if (params.changeType === 'update') {
          changes = getTrackedChanges(
            params.originalData as Record<string, unknown>,
            params.updatedData as Record<string, unknown>,
            this.trackedFields,
            this.maskedFields
          );

          if (!changes.length) {
            return null;
          }
        } else {
          context = extractLogContext(
            this.contextFields,
            params.originalData as Record<string, unknown>,
            params.updatedData as Record<string, unknown>,
            null,
            null,
            this.maskedFields
          );
        }

        const logEntry = buildLogEntry({
          model_id: params.modelId,
          model_name: this.modelName,
          change_type: params.changeType,
          logs: changes,
          created_by: params.user,
          original_doc: params.originalData,
          updated_doc: params.updatedData,
          context,
          saveWholeDoc: this.saveWholeDoc,
          compressDocs: this.compressDocs,
          maskedFields: this.maskedFields,
        });

        return logEntry;
      })
      .filter((op): op is NonNullable<typeof op> => op !== null);

    if (!histories.length) {
      return;
    }

    try {
      await this.logHistorySaver(this, histories);
    } catch (err) {
      this.logger.error(
        err as Error,
        `[pluginLogHistory: saveLogHistoryBatch] Failed to write log history. Model: ${this.modelName}.`
      );
    }
  }

  /**
   * Process documents in batches for bulk operations, respecting maxBatchLog and batchSize limits.
   * This method helps prevent memory issues and database overload during large operations.
   *
   * @param docs - The documents to process.
   * @param processFn - The function to process each batch.
   * @param operationName - The operation name for logging purposes.
   * @param user - User information for the operation.
   */
  private async batchLogHistory<T>(
    docs: T[],
    processFn: (batch: T[], user?: unknown) => Promise<void>,
    operationName = 'batch',
    user: unknown = null
  ): Promise<void> {
    const maxBatchLog = this.maxBatchLog;
    let processed = 0;
    let skipped = 0;
    let batch: T[] = [];

    for (const doc of docs) {
      if (processed >= maxBatchLog) {
        skipped++;
        continue;
      }

      batch.push(doc);
      processed++;

      if (batch.length >= this.batchSize) {
        await processFn(batch, user);
        batch = [];
      }
    }

    if (batch.length > 0) {
      await processFn(batch, user);
    }

    if (skipped > 0) {
      this.logger.warn(
        `[ChangeLogPlugin:${operationName}] Skipped logging for ${skipped} documents (limit: ${maxBatchLog}) in model: ${this.modelName}`
      );
    }
  }

  /**
   * Create the pre-update hook for handling query-based update operations.
   * This hook intercepts updateOne, updateMany, and findOneAndUpdate operations.
   *
   * @returns The pre-update hook function.
   */
  createPreUpdateHook() {
    const self = this;

    return async function preUpdateHook(this: Query<unknown, unknown>) {
      let modelId: string | number | Types.ObjectId | undefined;

      try {
        const query = this;
        const model = query.model;
        const filter = query.getFilter();
        const update = query.getUpdate() as Record<string, unknown>;
        const options = query.getOptions() ?? {};
        const context = (options as { context?: Record<string, unknown> }).context ?? {};

        const originalDoc = (await model.findOne(filter).select(self.selectTrackedFields).lean()) as Record<
          string,
          unknown
        > | null;

        const updateFields = self.extractUpdateFields(update, originalDoc);

        let isSoftDelete = false;
        if (self.softDelete && updateFields && originalDoc) {
          const wasDeleted = self.softDelete(originalDoc);
          const willBeDeleted = self.softDelete({ ...originalDoc, ...updateFields });
          if (!wasDeleted && willBeDeleted) {
            isSoftDelete = true;
          }
        }

        const updatedData = originalDoc ? { ...originalDoc, ...updateFields } : updateFields;

        modelId = getValueByPath(updatedData, self.modelKeyId) as string | number | Types.ObjectId;
        if (!modelId) {
          modelId = getValueByPath(filter, self.modelKeyId) as string | number | Types.ObjectId;
        }

        const user = self.extractUser({
          doc: updatedData,
          context,
          userField: self.userField,
        });

        if (!originalDoc && (options as { upsert?: boolean }).upsert) {
          if (!modelId) {
            this.setOptions({
              ...this.getOptions(),
              writeCreateLogHistory: true,
            });
          } else {
            await self.saveLogHistory({
              modelId: modelId!,
              changeType: 'create',
              user,
              updatedData,
            });
          }

          return;
        }

        if (isSoftDelete && originalDoc) {
          await self.saveLogHistory({
            modelId: modelId!,
            originalData: originalDoc,
            updatedData,
            changeType: 'delete',
            user,
          });

          return;
        }

        if (originalDoc) {
          await self.saveLogHistory({
            modelId: modelId!,
            originalData: originalDoc,
            updatedData,
            changeType: 'update',
            user,
          });
        }
      } catch (err) {
        self.logger.error(
          err as Error,
          `[pluginLogHistory: preUpdateHook] Failed to write log history. Model: ${self.modelName}. ID: ${modelId}.`
        );
      } finally {
        return;
      }
    };
  }

  /**
   * Create the post-update hook for handling query-based update operations.
   * This hook intercepts updateOne, updateMany, and findOneAndUpdate operations.
   *
   * @returns The post-update hook function.
   */
  createPostUpdateHook() {
    const self = this;

    return async function postUpdateHook(this: Query<unknown, unknown>, result: unknown) {
      let modelId: string | number | Types.ObjectId | undefined;

      try {
        const query = this;

        if (query.getOptions().writeCreateLogHistory !== true || !isRecord(result)) {
          return;
        }

        const filter = query.getFilter();
        const options = query.getOptions() ?? {};
        const context = (options as { context?: Record<string, unknown> }).context ?? {};

        modelId = getValueByPath(result, self.modelKeyId) as string | number | Types.ObjectId;
        if (!modelId) {
          modelId = getValueByPath(filter, self.modelKeyId) as string | number | Types.ObjectId;
        }

        const user = self.extractUser({
          doc: result,
          context,
          userField: self.userField,
        });

        await self.saveLogHistory({
          modelId: modelId!,
          changeType: 'create',
          user,
          updatedData: result,
        });
      } catch (err) {
        self.logger.error(
          err as Error,
          `[pluginLogHistory: postUpdateHook] Failed to write log history. Model: ${self.modelName}. ID: ${modelId}.`
        );
      } finally {
        return;
      }
    };
  }

  /**
   * Create the pre-save hook for handling document save operations.
   * This hook intercepts both create and update operations through document.save().
   *
   * @returns The pre-save hook function.
   */
  createPreSaveHook() {
    const self = this;

    return async function preSaveHook(this: Document) {
      let modelId: string | number | Types.ObjectId | undefined;

      try {
        const doc = this;
        const isNew = doc.isNew;

        const user = self.extractUser({
          doc: doc.toObject(),
          userField: self.userField,
        });

        modelId = getValueByPath(doc.toObject(), self.modelKeyId) as string | number | Types.ObjectId;

        if (isNew) {
          await self.saveLogHistory({
            modelId: modelId!,
            changeType: 'create',
            user,
            updatedData: toPlainObject(doc),
          });
        } else {
          const originalDoc = (await (doc.constructor as Model<Document>)
            .findById(doc._id)
            .select(self.selectTrackedFields)
            .lean()) as Record<string, unknown> | null;

          if (!originalDoc) {
            return;
          }

          let isSoftDelete = false;
          if (self.softDelete) {
            const wasDeleted = self.softDelete(originalDoc);
            const willBeDeleted = self.softDelete(doc.toObject());
            if (!wasDeleted && willBeDeleted) {
              isSoftDelete = true;
            }
          }

          const changeType: ChangeType = isSoftDelete ? 'delete' : 'update';

          await self.saveLogHistory({
            modelId: modelId!,
            originalData: originalDoc,
            updatedData: toPlainObject(doc),
            changeType,
            user,
          });
        }
      } catch (err) {
        self.logger.error(
          err as Error,
          `[pluginLogHistory: preSaveHook] Failed to write log history. Model: ${self.modelName}. ID: ${modelId}.`
        );
      } finally {
        return;
      }
    };
  }

  /**
   * Create the pre-insertMany hook for handling bulk insert operations.
   * This hook processes multiple documents efficiently in batches.
   *
   * @returns The pre-insertMany hook function.
   */
  createPreInsertManyHook() {
    const self = this;

    return async function preInsertManyHook(this: Model<Document>, docs: Document[]) {
      try {
        await self.batchLogHistory(
          docs,
          async (batch: Document[]) => {
            const logEntryParams: BatchLogEntryParams[] = [];

            for (const doc of batch) {
              if (!doc._id) {
                (doc as Document & { _id: Types.ObjectId })._id = new mongoose.Types.ObjectId();
              }

              const modelId = getValueByPath(doc.toObject ? doc.toObject() : doc, self.modelKeyId) as
                | string
                | number
                | Types.ObjectId;
              const userData = self.extractUser({
                doc: doc.toObject ? doc.toObject() : doc,
                userField: self.userField,
              });

              logEntryParams.push({
                modelId: modelId!,
                changeType: 'create',
                updatedData: doc instanceof Document ? toPlainObject(doc) : doc,
                user: userData,
              });
            }

            await self.saveLogHistoryBatch(logEntryParams);
          },
          'insertMany'
        );
      } catch (err) {
        self.logger.error(
          err as Error,
          `[pluginLogHistory: preInsertManyHook] Failed to write log history. Model: ${self.modelName}.`
        );
      } finally {
        return;
      }
    };
  }

  /**
   * Create the pre-delete hook for handling delete operations.
   * This hook intercepts deleteOne, deleteMany, and findOneAndDelete operations.
   *
   * @returns The pre-delete hook function.
   */
  createPreDeleteHook() {
    const self = this;

    return async function preDeleteHook(this: Query<unknown, unknown>) {
      try {
        const query = this;
        const model = query.model;
        const filter = query.getFilter();
        const options = query.getOptions() ?? {};
        const context = (options as { context?: Record<string, unknown> }).context ?? {};

        const docs = (await model.find(filter).lean()) as Record<string, unknown>[];

        await self.batchLogHistory(
          docs,
          async (batch: Record<string, unknown>[]) => {
            const logEntryParamsArray: BatchLogEntryParams[] = [];

            for (const doc of batch) {
              const modelId = getValueByPath(doc, self.modelKeyId) as string | number | Types.ObjectId;
              const userData = self.extractUser({
                doc,
                context,
                userField: self.userField,
              });

              logEntryParamsArray.push({
                modelId: modelId!,
                originalData: doc,
                changeType: 'delete',
                user: userData,
              });
            }

            await self.saveLogHistoryBatch(logEntryParamsArray);
          },
          'deleteMany'
        );
      } catch (err) {
        self.logger.error(
          err as Error,
          `[pluginLogHistory: preDeleteHook] Failed to write log history. Model: ${self.modelName}.`
        );
      } finally {
        return;
      }
    };
  }

  /**
   * Create the pre-updateMany hook for handling multi-document update operations.
   * Mirrors original JS implementation to log each affected document individually.
   */
  createPreUpdateManyHook() {
    const self = this;
    return async function preUpdateManyHook(this: Query<unknown, unknown>) {
      try {
        const query = this;
        const model = query.model as Model<Document>;
        const filter = query.getFilter();
        const update = query.getUpdate() as Record<string, unknown>;
        const options = query.getOptions() ?? {};
        const context = (options as { context?: Record<string, unknown> }).context ?? {};

        await model.find(filter).select(self.selectTrackedFields).lean().exec(); // Ensure the query is executed

        const originalDocs = (await model
          .find(filter)
          .select(self.selectTrackedFields)
          .lean()
          .exec()) as unknown as Record<string, unknown>[];

        await self.batchLogHistory(
          originalDocs,
          async (batch: Record<string, unknown>[]) => {
            const logEntryParams: BatchLogEntryParams[] = [];
            for (const originalDoc of batch) {
              if (!originalDoc) {
                continue;
              }
              const updateFields = self.extractUpdateFields(update, originalDoc);
              let isSoftDelete = false;
              if (self.softDelete && updateFields) {
                const wasDeleted = self.softDelete(originalDoc);
                const willBeDeleted = self.softDelete({ ...originalDoc, ...updateFields });
                if (!wasDeleted && willBeDeleted) {
                  isSoftDelete = true;
                }
              }
              const updatedData = { ...originalDoc, ...updateFields } as Record<string, unknown>;
              const modelId = (getValueByPath(updatedData, self.modelKeyId) ||
                getValueByPath(filter, self.modelKeyId)) as string | number | Types.ObjectId;
              const user = self.extractUser({ doc: updatedData, context, userField: self.userField });
              logEntryParams.push({
                modelId: modelId!,
                originalData: originalDoc,
                updatedData,
                changeType: isSoftDelete ? 'delete' : 'update',
                user,
              });
            }

            await self.saveLogHistoryBatch(logEntryParams);
          },
          'updateMany'
        );
      } catch (err) {
        (self.logger || console).error(
          err as Error,
          `[pluginLogHistory: preUpdateManyHook] Failed to write log history. Model: ${self.modelName}.`
        );
      } finally {
        return;
      }
    };
  }

  /**
   * Return the model id from a filter when it matches on the model key by equality
   * (e.g. `{ _id: id }`), or undefined for operator matches such as `{ _id: { $in: [...] } }`.
   *
   * @param filter - The query filter.
   * @returns The model id the filter matches on, if any.
   */
  private getEqualityId(filter: unknown): ModelId | undefined {
    if (!isRecord(filter)) {
      return undefined;
    }

    const value = filter[this.modelKeyId] ?? getValueByPath(filter, this.modelKeyId);

    if (value === undefined || value === null) {
      return undefined;
    }

    if (value instanceof Types.ObjectId || typeof value === 'string' || typeof value === 'number') {
      return value;
    }

    return undefined;
  }

  /**
   * Create the pre-bulkWrite hook for handling `Model.bulkWrite()` operations.
   * Each operation is logged individually (insertOne → create, updateOne/updateMany/replaceOne → update
   * or soft delete, deleteOne/deleteMany → delete). Documents touched by earlier operations in the same
   * bulkWrite are tracked in memory, so later operations on the same document diff against its
   * post-operation state rather than the stored state.
   *
   * Only registered when the `trackBulkWrite` option is true.
   *
   * @returns The pre-bulkWrite hook function.
   */
  createPreBulkWriteHook() {
    const self = this;

    return async function preBulkWriteHook(
      this: Model<mongoose.AnyObject>,
      bulkOps: Array<mongoose.AnyBulkWriteOperation>,
      options?: mongoose.MongooseBulkWriteOptions & { context?: Record<string, unknown> }
    ) {
      try {
        const model = this;
        const ops = bulkOps as unknown as Array<Record<string, unknown>>;
        const context = options?.context ?? {};
        const entries: BatchLogEntryParams[] = [];

        // Latest state of documents touched earlier in this bulkWrite, keyed by model id. `null` = deleted.
        const touched = new Map<string, Record<string, unknown> | null>();

        const idOf = (doc: Record<string, unknown>) => getValueByPath(doc, self.modelKeyId) as ModelId | undefined;

        const applyTouched = (doc: Record<string, unknown>): Record<string, unknown> | null => {
          const id = idOf(doc);
          return id !== undefined && touched.has(String(id)) ? (touched.get(String(id)) ?? null) : doc;
        };

        const findOne = async (filter: unknown, trackedOnly: boolean) => {
          const filterId = self.getEqualityId(filter);
          const isIdOnlyFilter = filterId !== undefined && isRecord(filter) && Object.keys(filter).length === 1;

          if (isIdOnlyFilter && touched.has(String(filterId))) {
            return touched.get(String(filterId)) ?? null;
          }

          const query = model.findOne(filter as QueryFilter<unknown>);
          const doc = (await (trackedOnly ? query.select(self.selectTrackedFields) : query).lean()) as Record<
            string,
            unknown
          > | null;

          return doc ? applyTouched(doc) : null;
        };

        const findMany = async (filter: unknown, trackedOnly: boolean) => {
          const query = model.find(filter as QueryFilter<unknown>);
          const docs = (await (trackedOnly ? query.select(self.selectTrackedFields) : query).lean()) as Record<
            string,
            unknown
          >[];

          return docs.map(applyTouched).filter((doc): doc is Record<string, unknown> => doc !== null);
        };

        const logUpdate = (
          originalDoc: Record<string, unknown>,
          updatedData: Record<string, unknown>,
          filter: unknown
        ) => {
          let changeType: ChangeType = 'update';

          if (self.softDelete && !self.softDelete(originalDoc) && self.softDelete(updatedData)) {
            changeType = 'delete';
          }

          const modelId = idOf(updatedData) ?? self.getEqualityId(filter);

          entries.push({
            modelId: modelId!,
            originalData: originalDoc,
            updatedData,
            changeType,
            user: self.extractUser({ doc: updatedData, context, userField: self.userField }),
          });

          if (modelId !== undefined) {
            touched.set(String(modelId), updatedData);
          }
        };

        const logCreate = (createdDoc: Record<string, unknown>, modelId: ModelId) => {
          entries.push({
            modelId,
            updatedData: createdDoc,
            changeType: 'create',
            user: self.extractUser({ doc: createdDoc, context, userField: self.userField }),
          });

          touched.set(String(modelId), createdDoc);
        };

        const logDelete = (originalDoc: Record<string, unknown>) => {
          const modelId = idOf(originalDoc);

          entries.push({
            modelId: modelId!,
            originalData: originalDoc,
            changeType: 'delete',
            user: self.extractUser({ doc: originalDoc, context, userField: self.userField }),
          });

          if (modelId !== undefined) {
            touched.set(String(modelId), null);
          }
        };

        const handleUpdateOne = async (
          op: Record<string, unknown>,
          updateKey: 'update' | 'replacement',
          isReplace: boolean
        ) => {
          const filter = op.filter;
          const update = op[updateKey];

          if (!isRecord(update)) {
            self.logger.warn(
              `[ChangeLogPlugin:bulkWrite] Skipped logging for an update pipeline or invalid update in model: ${self.modelName}`
            );
            return;
          }

          const originalDoc = await findOne(filter, true);

          if (originalDoc) {
            const updatedData = isReplace
              ? { ...update, [self.modelKeyId]: idOf(originalDoc) }
              : { ...originalDoc, ...self.extractUpdateFields(update, originalDoc) };

            logUpdate(originalDoc, updatedData, filter);
            return;
          }

          if (op.upsert !== true) {
            return;
          }

          // Upsert that will insert. Make sure the new document's id is known before the write.
          const createdDoc = isReplace ? { ...update } : self.extractUpdateFields(update, null);
          let modelId = idOf(createdDoc) ?? self.getEqualityId(filter);

          if (modelId === undefined && self.modelKeyId === '_id') {
            modelId = new Types.ObjectId();

            if (isReplace) {
              update._id = modelId;
            } else {
              update.$setOnInsert = { ...(isRecord(update.$setOnInsert) ? update.$setOnInsert : {}), _id: modelId };
            }
          }

          if (modelId === undefined) {
            self.logger.warn(
              `[ChangeLogPlugin:bulkWrite] Skipped logging for an upsert without a "${self.modelKeyId}" in model: ${self.modelName}`
            );
            return;
          }

          if (self.modelKeyId === '_id') {
            createdDoc._id = modelId;
          }

          logCreate(createdDoc, modelId);
        };

        for (const op of ops) {
          if (isRecord(op.insertOne)) {
            const document = op.insertOne.document as Record<string, unknown> & {
              toObject?: () => Record<string, unknown>;
            };

            if (!isRecord(document)) {
              continue;
            }

            if (self.modelKeyId === '_id' && (document._id === undefined || document._id === null)) {
              document._id = new Types.ObjectId();
            }

            const createdDoc = typeof document.toObject === 'function' ? document.toObject() : { ...document };
            const modelId = idOf(createdDoc);

            if (modelId !== undefined) {
              logCreate(createdDoc, modelId);
            }
          } else if (isRecord(op.updateOne)) {
            await handleUpdateOne(op.updateOne, 'update', false);
          } else if (isRecord(op.replaceOne)) {
            await handleUpdateOne(op.replaceOne, 'replacement', true);
          } else if (isRecord(op.updateMany)) {
            const { filter, update } = op.updateMany;

            if (!isRecord(update)) {
              self.logger.warn(
                `[ChangeLogPlugin:bulkWrite] Skipped logging for an update pipeline or invalid update in model: ${self.modelName}`
              );
              continue;
            }

            for (const originalDoc of await findMany(filter, true)) {
              logUpdate(originalDoc, { ...originalDoc, ...self.extractUpdateFields(update, originalDoc) }, filter);
            }
          } else if (isRecord(op.deleteOne)) {
            const originalDoc = await findOne(op.deleteOne.filter, false);

            if (originalDoc) {
              logDelete(originalDoc);
            }
          } else if (isRecord(op.deleteMany)) {
            for (const originalDoc of await findMany(op.deleteMany.filter, false)) {
              logDelete(originalDoc);
            }
          }
        }

        await self.batchLogHistory(
          entries,
          async (batch: BatchLogEntryParams[]) => {
            await self.saveLogHistoryBatch(batch);
          },
          'bulkWrite'
        );
      } catch (err) {
        self.logger.error(
          err as Error,
          `[pluginLogHistory: preBulkWriteHook] Failed to write log history. Model: ${self.modelName}.`
        );
      } finally {
        return;
      }
    };
  }
}

type ModelId = string | number | Types.ObjectId;

/**
 * The main plugin function that can be used with Mongoose schemas.
 * This function creates a plugin instance and attaches all necessary hooks to the schema.
 *
 * @param schema - The Mongoose schema to apply the plugin to.
 * @param options - Plugin configuration options.
 */
export function changeLoggingPlugin(schema: mongoose.Schema, options: PluginOptions = {}) {
  if (!options.modelName) {
    throw new Error('Plugin option "modelName" is required');
  }

  const pluginInstance = new ChangeLogPlugin({ ...options, modelName: options.modelName });

  if (options.logHistorySaver === undefined) {
    (schema.statics as Record<string, unknown>).getHistoriesById = async function (
      modelId: string | number | Types.ObjectId,
      fields?: ProjectionType<LogHistoryDocument>,
      findOptions?: QueryOptions<LogHistoryDocument>
    ): Promise<LogHistoryEntry[]> {
      const historyModel: LogHistoryModel = pluginInstance.getLogHistoryModelPlugin();
      const query: QueryFilter<LogHistoryDocument> = {
        model_id: typeof modelId !== 'number' && isValidObjectId(modelId) ? new Types.ObjectId(modelId) : modelId,
        is_deleted: false,
      };
      if (pluginInstance.singleCollection) query.model = pluginInstance.modelName;

      const logs = (await historyModel.find(query, fields, findOptions).lean().exec()) as LogHistoryEntry[];

      if (pluginInstance.compressDocs) {
        for (const log of logs) {
          if (log?.original_doc) {
            log.original_doc = decompressObject(log.original_doc as Buffer);
          }
          if (log?.updated_doc) {
            log.updated_doc = decompressObject(log.updated_doc as Buffer);
          }
        }
      }
      return logs;
    };
  }

  const preUpdateHook = pluginInstance.createPreUpdateHook();
  const postUpdateHook = pluginInstance.createPostUpdateHook();
  const preUpdateManyHook = pluginInstance.createPreUpdateManyHook();
  const preSaveHook = pluginInstance.createPreSaveHook();
  const preInsertManyHook = pluginInstance.createPreInsertManyHook();
  const preDeleteHook = pluginInstance.createPreDeleteHook();

  schema.pre('updateOne', preUpdateHook);
  schema.post('updateOne', postUpdateHook);
  schema.pre('findOneAndUpdate', preUpdateHook);
  schema.post('findOneAndUpdate', postUpdateHook);
  schema.pre('findOneAndReplace', preUpdateHook);
  schema.post('findOneAndReplace', postUpdateHook);
  schema.pre('replaceOne', preUpdateHook);
  schema.post('replaceOne', postUpdateHook);

  schema.pre('updateMany', preUpdateManyHook);

  schema.pre('save', preSaveHook);
  schema.pre('insertMany', preInsertManyHook);

  schema.pre('findOneAndDelete', preDeleteHook);
  schema.pre('deleteOne', preDeleteHook);
  schema.pre('deleteMany', preDeleteHook);

  if (pluginInstance.trackBulkWrite) {
    schema.pre('bulkWrite', pluginInstance.createPreBulkWriteHook());
  }
}
