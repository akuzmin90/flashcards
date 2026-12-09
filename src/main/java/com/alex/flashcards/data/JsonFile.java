package com.alex.flashcards.data;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.nio.file.StandardCopyOption;
import java.util.Optional;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import tools.jackson.core.JacksonException;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.ObjectMapper;

/**
 * One JSON file in the data directory - something the app writes itself rather than reads
 * from the repository, and so something that must survive both a crash and a bad edit.
 *
 * @param <T> what the file holds
 */
public class JsonFile<T> {

	private static final Logger log = LoggerFactory.getLogger(JsonFile.class);

	private final ObjectMapper mapper;

	private final TypeReference<T> type;

	private final Path file;

	public JsonFile(String dataDir, String fileName, TypeReference<T> type, ObjectMapper mapper) {
		this.mapper = mapper;
		this.type = type;
		this.file = Paths.get(dataDir).resolve(fileName).toAbsolutePath();
	}

	public Path path() {
		return file;
	}

	/**
	 * @return what the file holds, or nothing when it does not exist yet or cannot be made
	 * sense of
	 */
	public Optional<T> read() {
		if (!Files.isReadable(file)) {
			return Optional.empty();
		}
		try {
			return Optional.ofNullable(mapper.readValue(Files.readString(file, StandardCharsets.UTF_8), type));
		}
		catch (IOException | JacksonException ex) {
			// Starting empty would quietly overwrite whatever is in there on the next save,
			// so put it out of harm's way instead and let it be looked at.
			Path aside = file.resolveSibling(file.getFileName() + ".unreadable");
			log.error("Cannot read {} - keeping it as {} and starting empty", file, aside.getFileName(), ex);
			try {
				Files.move(file, aside, StandardCopyOption.REPLACE_EXISTING);
			}
			catch (IOException moveFailed) {
				log.error("Could not move {} aside either", file, moveFailed);
			}
			return Optional.empty();
		}
	}

	/**
	 * Writes beside the real file and renames it into place, so that a crash half way through
	 * leaves the previous contents intact rather than half-written ones.
	 */
	public void write(T value) {
		Path dir = file.getParent();
		Path temp = null;
		try {
			String json = mapper.writeValueAsString(value);
			Files.createDirectories(dir);
			temp = Files.createTempFile(dir, file.getFileName().toString(), ".tmp");
			Files.writeString(temp, json, StandardCharsets.UTF_8);
			try {
				Files.move(temp, file, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
			}
			catch (AtomicMoveNotSupportedException ex) {
				Files.move(temp, file, StandardCopyOption.REPLACE_EXISTING);
			}
			temp = null;
		}
		catch (IOException | JacksonException ex) {
			log.error("Cannot save {}", file, ex);
		}
		finally {
			if (temp != null) {
				try {
					Files.deleteIfExists(temp);
				}
				catch (IOException ignored) {
					// Nothing more to do about a leftover temporary file.
				}
			}
		}
	}

}
