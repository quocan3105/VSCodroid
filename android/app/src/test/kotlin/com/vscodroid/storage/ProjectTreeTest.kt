package com.vscodroid.storage

import com.vscodroid.SourceScan
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.io.File
import java.io.FileNotFoundException
import java.nio.file.Files

/** What Android's Files app is shown of the projects folder, and what it can do there. */
class ProjectTreeTest {

    @TempDir
    lateinit var files: File

    private lateinit var projects: File
    private lateinit var key: File
    private lateinit var tree: ProjectTree

    @BeforeEach
    fun setUp() {
        projects = File(files, "projects")
        File(projects, "blink/src").mkdirs()
        File(projects, "blink/src/main.c").writeText("int main(void) {}\n")
        File(projects, "blink/.gitignore").writeText(".pio\n")
        // Beside the projects, as the home folder is on a device.
        key = File(files, "home/.ssh/id_ed25519")
        key.parentFile!!.mkdirs()
        key.writeText("a private key")
        tree = ProjectTree.of(projects)!!
    }

    private fun link(at: String, to: File) {
        Files.createSymbolicLink(File(projects, at).toPath(), to.toPath())
    }

    private fun refused(what: String, call: () -> Unit) {
        assertThrows(FileNotFoundException::class.java, { call() }, what)
    }

    @Test
    fun `a folder lists its files and folders, hidden ones too`() {
        assertEquals(listOf("projects/blink"), tree.children("projects"))
        assertEquals(listOf("projects/blink/.gitignore", "projects/blink/src"), tree.children("projects/blink").sorted())
        assertEquals("int main(void) {}\n", tree.file("projects/blink/src/main.c").readText())
    }

    @Test
    fun `an id cannot name anything outside the projects`() {
        for (id in listOf(
            "", "/", "home", "projectsx", "projects/", "projects//blink", "projects/.", "projects/..",
            "projects/../home/.ssh/id_ed25519", "projects/blink/../../home/.ssh/id_ed25519",
            "../home/.ssh/id_ed25519", key.path, "projects/${key.path}", "projects/blink/src/\u0000", "projects/none",
        )) {
            refused("the id '$id' was taken") { tree.file(id) }
            refused("the id '$id' was listed") { tree.children(id) }
            refused("the id '$id' was deleted") { tree.delete(id) }
            assertFalse(tree.isUnder("projects", id)) { "the id '$id' counts as part of the projects" }
        }
        assertTrue(key.isFile)
    }

    @Test
    fun `a link is not listed, opened or gone through`() {
        link("keys", key.parentFile!!)
        link("blink/key", key)
        link("blink/again", projects)

        assertEquals(listOf("projects/blink"), tree.children("projects"))
        assertEquals(listOf("projects/blink/.gitignore", "projects/blink/src"), tree.children("projects/blink").sorted())
        for (id in listOf("projects/keys", "projects/keys/id_ed25519", "projects/blink/key", "projects/blink/again/blink")) {
            refused("$id was reached through a link") { tree.file(id) }
            refused("a file was made through $id") { tree.create(id, "new", isFolder = false) }
            assertFalse(tree.isUnder("projects", id))
        }
    }

    @Test
    fun `deleting a folder takes the links in it and leaves what they point at`() {
        link("blink/keys", key.parentFile!!)
        tree.delete("projects/blink")
        assertFalse(File(projects, "blink").exists())
        assertEquals("a private key", key.readText())
    }

    @Test
    fun `deleting a file leaves the others`() {
        tree.delete("projects/blink/src/main.c")
        assertEquals(emptyList<String>(), tree.children("projects/blink/src"))
        assertTrue(File(projects, "blink/.gitignore").isFile)
    }

    @Test
    fun `the projects folder itself is neither deleted nor renamed`() {
        refused("the projects folder was deleted") { tree.delete("projects") }
        refused("the projects folder was renamed") { tree.rename("projects", "other") }
        assertTrue(File(projects, "blink/src/main.c").isFile)
    }

    @Test
    fun `a new file whose name is taken gets a number and the old one is kept`() {
        assertEquals("projects/blink/src/main (1).c", tree.create("projects/blink/src", "main.c", isFolder = false))
        assertEquals("projects/blink/src/main (2).c", tree.create("projects/blink/src", "main.c", isFolder = false))
        assertEquals("projects/blink (1)", tree.create("projects", "blink", isFolder = true))
        assertEquals("int main(void) {}\n", File(projects, "blink/src/main.c").readText())
        assertTrue(File(projects, "blink (1)").isDirectory)
        assertEquals(0L, File(projects, "blink/src/main (1).c").length())
    }

    @Test
    fun `the number goes before the extension, and a name that starts with a dot has none`() {
        assertEquals("a.tar (1).gz", ProjectTree.numbered("a.tar.gz", 1, isFolder = false))
        assertEquals(".gitignore (1)", ProjectTree.numbered(".gitignore", 1, isFolder = false))
        assertEquals("Makefile (2)", ProjectTree.numbered("Makefile", 2, isFolder = false))
        assertEquals("v1.2 (1)", ProjectTree.numbered("v1.2", 1, isFolder = true))
    }

    @Test
    fun `a name that is a path is refused`() {
        for (name in listOf("", ".", "..", "../x", "a/b", "/x", "a\u0000")) {
            refused("a file was made as '$name'") { tree.create("projects/blink", name, isFolder = false) }
            refused("a folder was made as '$name'") { tree.create("projects/blink", name, isFolder = true) }
            refused("a file was renamed to '$name'") { tree.rename("projects/blink/.gitignore", name) }
        }
    }

    @Test
    fun `a rename keeps the content and refuses a taken name`() {
        assertEquals("projects/blink/src/app.c", tree.rename("projects/blink/src/main.c", "app.c"))
        assertEquals("int main(void) {}\n", File(projects, "blink/src/app.c").readText())
        assertEquals("projects/blink/src/app.c", tree.rename("projects/blink/src/app.c", "app.c"))

        File(projects, "blink/src/main.c").writeText("other")
        refused("a rename replaced another file") { tree.rename("projects/blink/src/app.c", "main.c") }
        assertEquals("other", File(projects, "blink/src/main.c").readText())
        assertEquals("projects/led", tree.rename("projects/blink", "led"))
    }

    @Test
    fun `a file is under the folders above it and under no other`() {
        File(projects, "blink2").mkdirs()
        assertTrue(tree.isUnder("projects", "projects/blink/src/main.c"))
        assertTrue(tree.isUnder("projects/blink", "projects/blink/src/main.c"))
        assertFalse(tree.isUnder("projects/blink", "projects/blink2"))
        assertFalse(tree.isUnder("projects/blink/src", "projects/blink"))
    }

    @Test
    fun `there is no tree without a projects folder, or when it is a link`() {
        assertNull(ProjectTree.of(File(files, "none")))
        val elsewhere = File(files, "linked")
        Files.createSymbolicLink(elsewhere.toPath(), key.parentFile!!.toPath())
        assertNull(ProjectTree.of(elsewhere))
    }

    /**
     * The parts no JVM test can run, read out of the source: only the system may call the
     * provider, and the app's own folder picker leaves it out, since a project picked there
     * would be copied into the app a second time.
     */
    @Test
    fun `the provider is the system's to call and the app's own picker leaves it out`() {
        val manifest = File("src/main/AndroidManifest.xml").readText()
        val provider = manifest.substringAfter("<provider").substringBefore("</provider>")
        assertEquals(1, Regex("<provider").findAll(manifest).count())
        for (needed in listOf(
            """android:name=".storage.ProjectsDocumentsProvider"""",
            """android:authorities="${'$'}{applicationId}.documents"""",
            """android:permission="android.permission.MANAGE_DOCUMENTS"""",
            """android:grantUriPermissions="true"""",
            """<action android:name="android.content.action.DOCUMENTS_PROVIDER" />""",
        )) {
            assertTrue(needed in provider) { "the provider's declaration lacks $needed" }
        }
        assertFalse("readPermission" in provider || "writePermission" in provider) {
            "a read or write permission of its own replaces MANAGE_DOCUMENTS for that half"
        }

        val activity = SourceScan.withoutComments(SourceScan.read("src/main/kotlin/com/vscodroid/MainActivity.kt"))
        val launcher = activity.substringAfter("val folderPickerLauncher").substringBefore("handleSafFolderSelected")
        assertTrue("PickDeviceFolder()" in launcher) { "the folder picker is not the one that leaves the projects out" }
        val picker = SourceScan.withoutComments(
            SourceScan.read("src/main/kotlin/com/vscodroid/storage/ProjectsDocumentsProvider.kt"),
        ).substringAfter("class PickDeviceFolder").substringBefore("class ProjectsDocumentsProvider")
        assertTrue("putExtra(DocumentsContract.EXTRA_EXCLUDE_SELF, true)" in picker) {
            "the folder picker offers the app's own projects again"
        }
    }
}
