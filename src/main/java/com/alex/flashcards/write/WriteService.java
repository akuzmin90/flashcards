package com.alex.flashcards.write;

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
 * The write deck, shared between devices through a JSON file on disk.
 *
 * <p>There is no central truth about what the deck holds, because each device goes on
 * working while it is offline. So a device does not send what the deck should now be - it
 * sends what it knows, and every word is settled on its own by whichever side changed it
 * last. Two devices that have both been used apart end up agreeing, with no change lost
 * except one that was overwritten on purpose elsewhere.
 *
 * <p>This leans on the devices' clocks agreeing roughly, which for one person's phone and
 * laptop they do.
 */
@Service
public class WriteService {

	private static final Logger log = LoggerFactory.getLogger(WriteService.class);

	private static final String FILE_NAME = "write.json";

	private static final TypeReference<Map<String, Mark>> MARKS = new TypeReference<>() {
	};

	private final JsonFile<Map<String, Mark>> file;

	private final Map<String, Mark> marks = new HashMap<>();

	public WriteService(@Value("${flashcards.data-dir:data}") String dataDir, ObjectMapper mapper) {
		this.file = new JsonFile<>(dataDir, FILE_NAME, MARKS, mapper);
		this.marks.putAll(file.read().orElse(Map.of()));
		log.info("Write deck: {} words marked, kept in {}", marked(), file.path());
	}

	public synchronized Map<String, Mark> all() {
		return Map.copyOf(marks);
	}

	/**
	 * Folds one device's marks into the shared set and hands back the result, which is what
	 * that device should now show.
	 */
	public synchronized Map<String, Mark> merge(Map<String, Mark> incoming) {
		int changed = 0;
		for (Map.Entry<String, Mark> entry : incoming.entrySet()) {
			String thai = entry.getKey();
			Mark theirs = entry.getValue();
			if (theirs == null || thai == null || thai.isBlank()) {
				continue;
			}
			Mark mine = marks.get(thai);
			// Ties go to what is already here. Whichever way they fall, the answer below is
			// what both devices adopt, so they still agree afterwards.
			if (mine == null || theirs.at() > mine.at()) {
				marks.put(thai, theirs);
				changed++;
			}
		}
		if (changed > 0) {
			file.write(marks);
			log.info("Write deck: {} marks changed, {} words marked in all", changed, marked());
		}
		return Map.copyOf(marks);
	}

	private long marked() {
		return marks.values().stream().filter(Mark::marked).count();
	}

}
