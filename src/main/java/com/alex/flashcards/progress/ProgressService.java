package com.alex.flashcards.progress;

import java.util.HashMap;
import java.util.Map;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

import com.alex.flashcards.data.JsonFile;

import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.ObjectMapper;

/**
 * When each deck was last gone through without a single mistake, per mode - deck name, then
 * mode, then the moment in milliseconds since the epoch. Shared between devices through a
 * JSON file on disk, the same way the write deck is.
 *
 * <p>A clean run cannot be taken back, so there is nothing to settle between two devices
 * beyond which of them saw the later one: merging is keeping the newest moment for each
 * deck and mode.
 *
 * <p>What a mode is, and how old a run may be before the deck wants revising again, is the
 * page's business. Nothing here depends on either.
 */
@Service
public class ProgressService {

	private static final Logger log = LoggerFactory.getLogger(ProgressService.class);

	private static final String FILE_NAME = "progress.json";

	private static final TypeReference<Map<String, Map<String, Long>>> PASSES = new TypeReference<>() {
	};

	private final JsonFile<Map<String, Map<String, Long>>> file;

	private final Map<String, Map<String, Long>> passes = new HashMap<>();

	public ProgressService(@Value("${flashcards.data-dir:data}") String dataDir, ObjectMapper mapper) {
		this.file = new JsonFile<>(dataDir, FILE_NAME, PASSES, mapper);
		// Through the same door as a device's news, so a hand-edited file is tidied the same way.
		file.read().ifPresent(this::absorb);
		log.info("Progress: clean runs known for {} decks, kept in {}", passes.size(), file.path());
	}

	public synchronized Map<String, Map<String, Long>> all() {
		Map<String, Map<String, Long>> copy = new HashMap<>();
		passes.forEach((deck, modes) -> copy.put(deck, Map.copyOf(modes)));
		return copy;
	}

	/**
	 * Folds one device's clean runs into the shared set and hands back the result, which is
	 * what that device should now show.
	 */
	public synchronized Map<String, Map<String, Long>> merge(Map<String, Map<String, Long>> incoming) {
		int changed = absorb(incoming);
		if (changed > 0) {
			file.write(passes);
			log.info("Progress: {} clean runs recorded, {} decks in all", changed, passes.size());
		}
		return all();
	}

	/** @return how many deck-and-mode pairs moved forward */
	private int absorb(Map<String, Map<String, Long>> incoming) {
		// A device whose clock runs ahead must not be able to keep a deck fresh for ever.
		long now = System.currentTimeMillis();
		int changed = 0;
		for (Map.Entry<String, Map<String, Long>> deck : incoming.entrySet()) {
			String name = deck.getKey();
			if (name == null || name.isBlank() || deck.getValue() == null) {
				continue;
			}
			for (Map.Entry<String, Long> pass : deck.getValue().entrySet()) {
				String mode = pass.getKey();
				if (mode == null || mode.isBlank() || pass.getValue() == null) {
					continue;
				}
				long at = Math.min(pass.getValue(), now);
				Long known = passes.getOrDefault(name, Map.of()).get(mode);
				if (known == null || at > known) {
					passes.computeIfAbsent(name, missing -> new HashMap<>()).put(mode, at);
					changed++;
				}
			}
		}
		return changed;
	}

}
