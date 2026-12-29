package com.vscodroid.storage

import android.content.Context
import android.content.Intent
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.CancellationSignal
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.provider.DocumentsContract.Root
import android.provider.DocumentsProvider
import android.webkit.MimeTypeMap
import androidx.activity.result.contract.ActivityResultContracts
import com.vscodroid.R
import com.vscodroid.util.Environment
import java.io.File
import java.io.FileNotFoundException
import java.util.Locale

/**
 * Android's folder picker without this app's own entry in it, which [ProjectsDocumentsProvider]
 * adds for everyone: a project picked there would be copied into the app a second time.
 */
internal class PickDeviceFolder : ActivityResultContracts.OpenDocumentTree() {
    override fun createIntent(context: Context, input: Uri?): Intent =
        super.createIntent(context, input).putExtra(DocumentsContract.EXTRA_EXCLUDE_SELF, true)
}

/**
 * Shows the projects folder in Android's Files app and in the file picker of other apps.
 *
 * The folder is in the app's own storage, which no other app can read, so without this a project
 * could be copied out or looked at only from inside the editor. It is the projects folder and
 * nothing beside it: the home folder next to it holds keys and sign-ins. [ProjectTree] holds every
 * id to that.
 *
 * Only the system can call this provider (`MANAGE_DOCUMENTS` in the manifest). Another app gets at
 * a file or a folder here when the person picks it for that app in the system's picker, and at
 * nothing else.
 */
class ProjectsDocumentsProvider : DocumentsProvider() {

    override fun onCreate(): Boolean = true

    override fun queryRoots(projection: Array<String>?): Cursor {
        val rows = MatrixCursor(projection ?: ROOT_COLUMNS)
        val context = context ?: return rows
        // Before the first run has made the folder there is nothing to show.
        val folder = treeOf(context)?.file(ProjectTree.ROOT_ID) ?: return rows
        rows.newRow()
            .add(Root.COLUMN_ROOT_ID, ProjectTree.ROOT_ID)
            .add(Root.COLUMN_DOCUMENT_ID, ProjectTree.ROOT_ID)
            .add(Root.COLUMN_TITLE, context.getString(R.string.app_name))
            .add(Root.COLUMN_SUMMARY, "~/projects")
            .add(Root.COLUMN_ICON, R.mipmap.ic_launcher)
            .add(Root.COLUMN_FLAGS, Root.FLAG_LOCAL_ONLY or Root.FLAG_SUPPORTS_CREATE or Root.FLAG_SUPPORTS_IS_CHILD)
            .add(Root.COLUMN_AVAILABLE_BYTES, folder.usableSpace)
        return rows
    }

    override fun queryDocument(documentId: String, projection: Array<String>?): Cursor {
        val rows = MatrixCursor(projection ?: DOCUMENT_COLUMNS)
        addRow(rows, tree(), documentId)
        return rows
    }

    override fun queryChildDocuments(
        parentDocumentId: String, projection: Array<String>?, sortOrder: String?,
    ): Cursor {
        val rows = MatrixCursor(projection ?: DOCUMENT_COLUMNS)
        val tree = tree()
        for (id in tree.children(parentDocumentId)) {
            try {
                addRow(rows, tree, id)
            } catch (_: FileNotFoundException) {
                // Gone since the folder was read, as the files of a running build are.
            }
        }
        context?.let { rows.setNotificationUri(it.contentResolver, childrenUri(it, parentDocumentId)) }
        return rows
    }

    override fun isChildDocument(parentDocumentId: String, documentId: String): Boolean =
        tree().isUnder(parentDocumentId, documentId)

    override fun openDocument(documentId: String, mode: String, signal: CancellationSignal?): ParcelFileDescriptor {
        val file = tree().file(documentId)
        if (!file.isFile) throw FileNotFoundException("Not a file")
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.parseMode(mode))
    }

    override fun createDocument(parentDocumentId: String, mimeType: String, displayName: String): String {
        val id = tree().create(parentDocumentId, displayName, isFolder = mimeType == Document.MIME_TYPE_DIR)
        changed(parentDocumentId)
        return id
    }

    override fun renameDocument(documentId: String, displayName: String): String {
        val id = tree().rename(documentId, displayName)
        changed(ProjectTree.parentOf(documentId))
        return id
    }

    override fun deleteDocument(documentId: String) {
        try {
            tree().delete(documentId)
        } finally {
            // Also when some of it stayed, so the list shows what is left.
            changed(ProjectTree.parentOf(documentId))
        }
        revokeDocumentPermission(documentId)
    }

    private fun tree(): ProjectTree =
        context?.let(::treeOf) ?: throw FileNotFoundException("There is no projects folder yet")

    private fun addRow(rows: MatrixCursor, tree: ProjectTree, id: String) {
        val file = tree.file(id)
        val isRoot = id == ProjectTree.ROOT_ID
        val own = if (file.isDirectory) Document.FLAG_DIR_SUPPORTS_CREATE else Document.FLAG_SUPPORTS_WRITE
        val entry = if (isRoot) 0 else Document.FLAG_SUPPORTS_DELETE or Document.FLAG_SUPPORTS_RENAME
        rows.newRow()
            .add(Document.COLUMN_DOCUMENT_ID, id)
            .add(Document.COLUMN_DISPLAY_NAME, file.name)
            .add(Document.COLUMN_MIME_TYPE, if (file.isDirectory) Document.MIME_TYPE_DIR else mimeType(file.name))
            .add(Document.COLUMN_SIZE, if (file.isDirectory) null else file.length())
            .add(Document.COLUMN_LAST_MODIFIED, file.lastModified())
            .add(Document.COLUMN_FLAGS, own or entry)
    }

    private fun mimeType(name: String): String {
        val extension = name.substringAfterLast('.', "").lowercase(Locale.ROOT)
        // Asked first: Android takes `.ts` for a video, and knows no type for most source files.
        if (extension in TEXT_EXTENSIONS) return "text/plain"
        return MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension) ?: "application/octet-stream"
    }

    private fun changed(parentId: String) {
        context?.let { it.contentResolver.notifyChange(childrenUri(it, parentId), null) }
    }

    companion object {
        /** Android's Files app, under Google's name for it and the open-source one. */
        private val FILES_APPS = listOf("com.google.android.documentsui", "com.android.documentsui")

        private val ROOT_COLUMNS = arrayOf(
            Root.COLUMN_ROOT_ID, Root.COLUMN_DOCUMENT_ID, Root.COLUMN_TITLE, Root.COLUMN_SUMMARY,
            Root.COLUMN_ICON, Root.COLUMN_FLAGS, Root.COLUMN_AVAILABLE_BYTES,
        )

        private val DOCUMENT_COLUMNS = arrayOf(
            Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE,
            Document.COLUMN_SIZE, Document.COLUMN_LAST_MODIFIED, Document.COLUMN_FLAGS,
        )

        private val TEXT_EXTENSIONS = setOf(
            "c", "h", "cc", "cpp", "cxx", "hpp", "ino", "s", "ld", "cmake", "ini", "cfg", "conf", "properties",
            "js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx", "json", "jsonc", "css", "scss", "vue",
            "py", "rb", "go", "rs", "java", "kt", "kts", "gradle", "swift", "php", "lua", "sql", "sh", "bash",
            "md", "txt", "log", "csv", "toml", "yml", "yaml", "xml", "diff", "patch",
        )

        private fun treeOf(context: Context): ProjectTree? =
            ProjectTree.of(File(Environment.getProjectsDir(context)))

        private fun authority(context: Context): String = "${context.packageName}.documents"

        private fun childrenUri(context: Context, parentId: String): Uri =
            DocumentsContract.buildChildDocumentsUri(authority(context), parentId)

        /**
         * Opens the projects folder in Android's Files app, and answers whether the device has it.
         *
         * The app is named, because Samsung hides its icon and other apps say they open anything:
         * on a Galaxy Tab S8 three drawing apps answered for the same intent.
         */
        internal fun showInFiles(context: Context): Boolean {
            val root = DocumentsContract.buildRootUri(authority(context), ProjectTree.ROOT_ID)
            val intents = FILES_APPS.map { app ->
                Intent(Intent.ACTION_VIEW).setDataAndType(root, Root.MIME_TYPE_ITEM).setPackage(app)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            return AllFilesAccess.startFirstAvailable(context::startActivity, *intents.toTypedArray())
        }
    }
}
