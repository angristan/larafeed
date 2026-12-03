import { Button, FileInput, Group, Stack, Text } from '@mantine/core';
import { IconCheck, IconFileImport } from '@tabler/icons-react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';

import { ApplicationSectionHeader } from '../../components/ApplicationPage';
import { ErrorAlert } from '../../components/ErrorAlert';
import { createOpmlImportMutationOptions } from '../../queries/opml';

const MAX_OPML_BYTES = 2_000_000;
const MAX_OPML_CHARACTERS = 2_000_000;
const MAX_FILENAME_CHARACTERS = 255;
const ACCEPTED_OPML_EXTENSIONS = /\.(?:opml|xml)$/i;

function validateFile(file: File): string | null {
    const filename = file.name.trim();

    if (filename.length === 0 || !ACCEPTED_OPML_EXTENSIONS.test(filename)) {
        return 'Choose a file with an .opml or .xml extension.';
    }

    if (filename.length > MAX_FILENAME_CHARACTERS) {
        return `Use a filename with ${MAX_FILENAME_CHARACTERS.toLocaleString()} characters or fewer.`;
    }

    if (file.size > MAX_OPML_BYTES) {
        return 'Choose an OPML file smaller than 2 MB.';
    }

    return null;
}

/** Reads an OPML file in the browser, checks it, and starts the import. */
export function ImportForm() {
    const queryClient = useQueryClient();
    const uploadMutation = useMutation(
        createOpmlImportMutationOptions(queryClient),
    );
    const [file, setFile] = useState<File | null>(null);
    const [fileError, setFileError] = useState<string | null>(null);
    const [readingFile, setReadingFile] = useState(false);

    const handleFileChange = (nextFile: File | null) => {
        setFile(nextFile);
        setFileError(nextFile === null ? null : validateFile(nextFile));
        uploadMutation.reset();
    };

    const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();

        if (file === null) {
            setFileError('Choose an OPML file to import.');
            return;
        }

        const metadataError = validateFile(file);
        if (metadataError !== null) {
            setFileError(metadataError);
            return;
        }

        setReadingFile(true);
        setFileError(null);

        try {
            const opml = await file.text();
            if (opml.length === 0) {
                setFileError('The selected file is empty.');
                return;
            }
            if (opml.length > MAX_OPML_CHARACTERS) {
                setFileError(
                    `The selected file contains more than ${MAX_OPML_CHARACTERS.toLocaleString()} characters.`,
                );
                return;
            }

            uploadMutation.mutate(
                { opml, filename: file.name.trim() },
                {
                    onSuccess: () => {
                        setFile(null);
                        setFileError(null);
                    },
                },
            );
        } catch {
            setFileError('Larafeed could not read the selected file.');
        } finally {
            setReadingFile(false);
        }
    };

    const uploadPending = readingFile || uploadMutation.isPending;

    return (
        <section aria-labelledby="opml-upload-heading">
            <ApplicationSectionHeader
                description="Adds the feeds in the file, with their category paths."
                title={<span id="opml-upload-heading">Import OPML</span>}
            />
            <form onSubmit={handleSubmit}>
                <Stack gap="md">
                    <FileInput
                        accept=".opml,.xml,application/xml,text/xml"
                        clearable
                        description={`An .opml or .xml file, smaller than 2 MB and at most ${MAX_OPML_CHARACTERS.toLocaleString()} characters.`}
                        disabled={uploadPending}
                        error={fileError ?? undefined}
                        label="Upload OPML file"
                        leftSection={
                            <IconFileImport aria-hidden="true" size={18} />
                        }
                        onChange={handleFileChange}
                        placeholder="Select or drop an .opml file"
                        value={file}
                    />
                    <ErrorAlert
                        error={uploadMutation.error}
                        title="Import could not be started"
                    />
                    <Group gap="sm" mt="xs">
                        <Button
                            disabled={file === null || fileError !== null}
                            loading={uploadPending}
                            type="submit"
                            variant="filled"
                        >
                            Import subscriptions
                        </Button>
                        {uploadMutation.isSuccess && (
                            <Group c="dimmed" gap={6} role="status">
                                <IconCheck aria-hidden="true" size={16} />
                                <Text inherit size="sm">
                                    Import started. Larafeed is processing
                                    import #{uploadMutation.data.id}.
                                </Text>
                            </Group>
                        )}
                    </Group>
                </Stack>
            </form>
        </section>
    );
}
