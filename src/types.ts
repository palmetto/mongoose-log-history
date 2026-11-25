import { Document, Model, Types } from 'mongoose';

/**
 * Supported change types for logging operations.
 */
export type ChangeType = 'create' | 'update' | 'delete';

/**
 * Supported field-level change types.
 */
export type FieldChangeType = 'add' | 'edit' | 'remove';

/**
 * Supported array handling types for tracked fields.
 */
export type ArrayType = 'simple' | 'custom-key';

/**
 * Logger interface that the plugin expects.
 * Must support error and warn methods like console.
 */
export interface Logger {
  error(error: Error | unknown, message?: string): void;
  warn(message: string): void;
}

/**
 * Soft delete configuration for detecting delete operations.
 */
export type SoftDeleteConfig =
  | {
      /** The field path to check for soft delete status */
      field: string;
      /** The value that indicates a document is soft deleted */
      value: unknown;
    }
  | ((doc: Record<string, unknown>) => boolean);

/**
 * Context fields configuration for extracting additional metadata.
 * Can be either an array of field paths or an object with doc/item fields.
 */
export type ContextFields =
  | string[]
  | {
      /** Field paths to extract from the document itself */
      doc?: string[];
      /** Field paths to extract from array items (for array fields) */
      item?: string[];
    };

/**
 * Configuration for a single tracked field.
 */
export interface TrackedField {
  /** The field path using dot notation (e.g., 'status', 'user.name', 'items.0.qty') */
  value: string;

  /** Array handling type - only needed for array fields */
  arrayType?: ArrayType;

  /**
   * Key field for identifying objects in arrays when using 'custom-key' arrayType.
   * This field should uniquely identify each object in the array.
   */
  arrayKey?: string;

  /**
   * The field to track within array objects when using 'custom-key' arrayType.
   * If not specified, the entire object changes will be tracked.
   */
  valueField?: string;

  /**
   * Mask for this field's value in log entries, `context`, and `original_doc`/`updated_doc` snapshots.
   * It is keyed by the field's full path and also covers paths under it that have no mask of their own.
   * Use it for sensitive values that must not be stored in history.
   */
  mask?: Mask;

  /** Additional context fields to include in logs for this specific field */
  contextFields?: ContextFields;

  /**
   * Additional nested fields to track within array objects when using 'custom-key'.
   * Used for tracking multiple fields within complex array objects.
   */
  trackedFields?: TrackedField[];
}

/**
 * Main plugin configuration options.
 */
export interface PluginOptions {
  /**
   * Model identification name. If not provided, will use the model name.
   * This is used to identify which model the log entry belongs to.
   */
  modelName?: string;

  /**
   * Field path that serves as the unique identifier for the model.
   * Defaults to '_id'. Use dot notation for nested fields.
   */
  modelKeyId?: string;

  /**
   * Array of field configurations to track for changes.
   * Each field can have different tracking behavior (simple, array, custom-key).
   */
  trackedFields?: TrackedField[];

  /**
   * Global context fields to include in all log entries.
   * These are extracted from the document itself.
   */
  contextFields?: string[];

  /**
   * Soft delete configuration. When specified, updates that set the field
   * to the specified value will be logged as 'delete' operations instead of 'update'.
   */
  softDelete?: SoftDeleteConfig;

  /**
   * Whether to use a single log collection for all models ('log_histories')
   * or separate collections per model ('log_histories_{modelName}').
   * Defaults to false (separate collections).
   */
  singleCollection?: boolean;

  /**
   * Whether to save complete document snapshots in log entries.
   * This includes original_doc and updated_doc fields.
   * Defaults to false to save storage space.
   */
  saveWholeDoc?: boolean;

  /**
   * Maximum number of documents to process in bulk operations.
   * Helps prevent memory issues with large bulk operations.
   * Defaults to 1000.
   */
  maxBatchLog?: number;

  /**
   * Number of documents to process per batch in bulk operations.
   * Larger batches are more efficient but use more memory.
   * Defaults to 100.
   */
  batchSize?: number;

  /**
   * Custom logger instance. Must implement error() and warn() methods.
   * Defaults to console.
   */
  logger?: Logger;

  /**
   * Field path to extract user information from documents or context.
   * Uses dot notation. Falls back to common user fields if not found.
   * Defaults to 'created_by'.
   */
  userField?: string;

  /**
   * Whether to compress document snapshots using gzip when saveWholeDoc is true.
   * Helps reduce storage size for large documents.
   * Defaults to false.
   */
  compressDocs?: boolean;

  /**
   * Masks keyed by full dotted field path (array indexes are ignored), applied to `original_doc`/`updated_doc`
   * snapshots, logged values, and `context`. Merged with the `mask` of each tracked field; on the same path,
   * this option wins. Use it to mask a field that is not tracked, so its value never reaches the snapshots.
   */
  maskedFields?: MaskedFields;

  /**
   * Custom log history saver implementation.  If not provided, uses the default saver that writes to MongoDB.
   */
  logHistorySaver?: LogHistorySaver;

  /**
   * Whether to log changes made through `Model.bulkWrite()` (and APIs built on it).
   * Each operation in the bulk write is logged as its own create, update, or delete entry.
   * Opt-in because it adds a read per update/delete operation before the write runs.
   * Defaults to false.
   */
  trackBulkWrite?: boolean;
}

/**
 * Individual field-level change log entry.
 */
export interface FieldLog {
  /** The field path that changed */
  field_name: string;

  /** String representation of the value before the change */
  from_value: string | null | undefined;

  /** String representation of the value after the change */
  to_value: string | null | undefined;

  /** The type of change that occurred */
  change_type: FieldChangeType;

  /** Additional context specific to this field change */
  context?: Record<string, unknown>;
}

/**
 * Complete log history entry stored in the database.
 */
export interface LogHistoryEntry {
  /** The model name this log entry belongs to */
  model: string;

  /** The ObjectId of the document that was changed */
  model_id: Types.ObjectId | string | number;

  /** The type of change operation */
  change_type: ChangeType;

  /** Array of individual field changes */
  logs: FieldLog[];

  /** Information about who made the change */
  created_by?: unknown;

  /** Global context information for this change */
  context?: Record<string, unknown>;

  /** Complete original document snapshot (if saveWholeDoc is enabled) */
  original_doc?: unknown;

  /** Complete updated document snapshot (if saveWholeDoc is enabled) */
  updated_doc?: unknown;

  /** Whether this log entry represents a deleted document */
  is_deleted: boolean;

  /** Timestamp when the log entry was created */
  created_at: Date;
}

/**
 * Mongoose document interface for log history entries.
 */
export interface LogHistoryDocument extends Omit<Document, 'model'> {
  /** The model name this log entry belongs to */
  model: string;

  /** The ObjectId of the document that was changed */
  model_id: Types.ObjectId | string | number;

  /** The type of change operation */
  change_type: ChangeType;

  /** Array of individual field changes */
  logs: FieldLog[];

  /** Information about who made the change */
  created_by?: unknown;

  /** Global context information for this change */
  context?: Record<string, unknown>;

  /** Complete original document snapshot (if saveWholeDoc is enabled) */
  original_doc?: unknown;

  /** Complete updated document snapshot (if saveWholeDoc is enabled) */
  updated_doc?: unknown;

  /** Whether this log entry represents a deleted document */
  is_deleted: boolean;

  /** Timestamp when the log entry was created */
  created_at: Date;
}

/**
 * Mongoose model interface for log history collections.
 */
export interface LogHistoryModel extends Model<LogHistoryDocument> {}

/**
 * A mask can be a static string or a function that accepts the original value and returns a masked string.
 * A function mask is only called with a value at its own path that is not null or undefined; a null or
 * undefined value is stored as is, and a path under a function mask is stored as `****`.
 */
export type Mask = string | ((value: unknown) => string | null | undefined);

/**
 * A mapping of field paths to their masked values or masking functions.
 */
export type MaskedFields = Record<string, Mask>;

/**
 * Parameters for building a log entry.
 */
export interface BuildLogEntryParams {
  model_id: string | number | Types.ObjectId;
  model_name: string;
  change_type: ChangeType;
  logs: FieldLog[];
  created_by?: unknown;
  original_doc?: unknown;
  updated_doc?: unknown;
  context?: Record<string, unknown>;
  saveWholeDoc?: boolean;
  compressDocs?: boolean;
  /**
   * Masks applied to `original_doc` and `updated_doc`. Pass the same masks used for the logs.
   */
  maskedFields?: MaskedFields;
}

/**
 * Parameters for saving a single log history entry.
 */
export interface SaveLogHistoryParams {
  modelId: string | number | Types.ObjectId;
  originalData?: Record<string, unknown>;
  updatedData?: Record<string, unknown>;
  changeType?: ChangeType;
  user?: unknown;
}

/**
 * Parameters for batch log history operations.
 */
export interface BatchLogEntryParams {
  modelId: string | number | Types.ObjectId;
  originalData?: Record<string, unknown>;
  updatedData?: Record<string, unknown>;
  changeType: ChangeType;
  user?: unknown;
}

/**
 * User extraction parameters.
 */
export interface ExtractUserParams {
  doc?: Record<string, unknown>;
  context?: Record<string, unknown>;
  userField: string;
}

/**
 * Array difference result for simple arrays.
 */
export interface ArrayDiff<T = unknown> {
  added: T[];
  removed: T[];
}

/**
 * MongoDB Binary type interface for handling compressed data.
 */
export interface MongoBinary {
  _bsontype: 'Binary';
  buffer: Buffer;
}

export interface LogHistoryPlugin {
  readonly modelName: string;
  readonly modelKeyId: string;
  readonly trackedFields: TrackedField[];
  readonly contextFields: string[];
  readonly singleCollection: boolean;
  readonly saveWholeDoc: boolean;
  readonly maxBatchLog: number;
  readonly batchSize: number;
  readonly logger: Logger;
  readonly userField: string;
  readonly compressDocs: boolean;
  readonly maskedFields?: MaskedFields;

  /**
   * Get the log history model for the current plugin instance.
   * @returns The log history model for this plugin configuration.
   */
  getLogHistoryModelPlugin(): LogHistoryModel;
}

export type LogHistorySaver = (plugin: LogHistoryPlugin, histories: LogHistoryEntry[]) => Promise<void> | void;
