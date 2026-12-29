package com.vscodroid.storage

import com.vscodroid.util.StorageManager
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.nio.file.DirectoryIteratorException
import java.nio.file.FileAlreadyExistsException
import java.nio.file.Files
import java.nio.file.InvalidPathException
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.Path

/**
 * The projects folder as documents, for [ProjectsDocumentsProvider]: which file an id stands for,
 * and what may be done with it.
 *
 * An id is [ROOT_ID] for the folder itself, and that name with the path below it for the rest. It
 * comes from outside the app, so it is checked on every use: each part has to be a plain name, and
 * no part of the path may be a symbolic link. A link in a project can lead anywhere this app can
 * read, to `~/.ssh` or to an extension's sign-in, and one to a folder above itself would give a
 * copy of the project no end. So links are not listed either, and deleting a folder takes a link
 * in it away and leaves what it points at.
 */
internal class ProjectTree private constructor(private val root: Path) {

    fun file(id: String): File = path(id).toFile()

    /** The ids of what is in the folder [id], in no particular order. */
    fun children(id: String): List<String> {
        val folder = path(id)
        return refusing {
            Files.newDirectoryStream(folder).use { entries ->
                entries.filter(::isFileOrFolder).map { "$id/${it.fileName}" }
            }
        }
    }

    /** Whether [id] is the folder [parentId] or something under it. */
    fun isUnder(parentId: String, id: String): Boolean = try {
        path(id).startsWith(path(parentId))
    } catch (_: FileNotFoundException) {
        false
    }

    /**
     * Makes an empty file or folder in [parentId] and answers its id. A name that is taken gets a
     * number, `main (1).c`, and what has it already is left as it is.
     */
    fun create(parentId: String, name: String, isFolder: Boolean): String {
        val parent = path(parentId)
        requirePlain(name)
        return refusing {
            for (number in 0..MAX_NUMBER) {
                val free = if (number == 0) name else numbered(name, number, isFolder)
                try {
                    if (isFolder) Files.createDirectory(parent.resolve(free)) else Files.createFile(parent.resolve(free))
                    return@refusing "$parentId/$free"
                } catch (_: FileAlreadyExistsException) {
                    // The next number.
                }
            }
            throw FileNotFoundException("Every name for $name is taken")
        }
    }

    /** Gives [id] another name in the same folder and answers its new id. A taken name is refused. */
    fun rename(id: String, name: String): String {
        val path = path(id)
        if (id == ROOT_ID) throw FileNotFoundException("The projects folder keeps its name")
        requirePlain(name)
        if (path.fileName.toString() == name) return id
        refusing { Files.move(path, path.resolveSibling(name)) }
        return "${parentOf(id)}/$name"
    }

    /** Deletes [id], a folder with everything in it. The projects folder itself is refused. */
    fun delete(id: String) {
        val path = path(id)
        if (id == ROOT_ID) throw FileNotFoundException("The projects folder cannot be deleted")
        StorageManager.deleteRecursive(path.toFile(), root.toFile())
        if (Files.exists(path, NOFOLLOW_LINKS)) throw FileNotFoundException("Not everything could be deleted")
    }

    private fun path(id: String): Path {
        val names = if (id == ROOT_ID) emptyList() else id.removePrefix("$ROOT_ID/").split('/')
        if (id != ROOT_ID && !id.startsWith("$ROOT_ID/")) throw FileNotFoundException("Not a document of the projects")
        names.forEach(::requirePlain)
        return refusing {
            val path = names.fold(root) { folder, name -> folder.resolve(name) }
            // The same path only when nothing on the way is a link: the root is a real path already.
            if (path.toRealPath() != path || !isFileOrFolder(path)) throw FileNotFoundException("Not a file or a folder")
            path
        }
    }

    companion object {
        const val ROOT_ID = "projects"
        private const val MAX_NUMBER = 99

        /** The tree of [folder], or null when that is not a folder, or is a link to one. */
        fun of(folder: File): ProjectTree? = try {
            folder.toPath().takeIf { Files.isDirectory(it, NOFOLLOW_LINKS) }?.let { ProjectTree(it.toRealPath()) }
        } catch (_: IOException) {
            null
        }

        fun parentOf(id: String): String = id.substringBeforeLast('/')

        internal fun numbered(name: String, number: Int, isFolder: Boolean): String {
            // From the second character on: the dot of `.gitignore` starts a name and no extension.
            val dot = if (isFolder) -1 else name.lastIndexOf('.')
            return if (dot > 0) "${name.take(dot)} ($number)${name.drop(dot)}" else "$name ($number)"
        }

        private fun isFileOrFolder(path: Path): Boolean =
            Files.isRegularFile(path, NOFOLLOW_LINKS) || Files.isDirectory(path, NOFOLLOW_LINKS)

        private fun requirePlain(name: String) {
            if (name.isEmpty() || name == "." || name == ".." || '/' in name || '\u0000' in name) {
                throw FileNotFoundException("Not a file name")
            }
        }

        /** What the file system refuses, as the one exception a documents provider may answer with. */
        private inline fun <T> refusing(work: () -> T): T = try {
            work()
        } catch (e: FileNotFoundException) {
            throw e
        } catch (e: IOException) {
            throw FileNotFoundException("${e.javaClass.simpleName}: ${e.message}")
        } catch (e: DirectoryIteratorException) {
            throw FileNotFoundException("The folder could not be read: ${e.message}")
        } catch (e: InvalidPathException) {
            throw FileNotFoundException("Not a file name: ${e.reason}")
        }
    }
}
